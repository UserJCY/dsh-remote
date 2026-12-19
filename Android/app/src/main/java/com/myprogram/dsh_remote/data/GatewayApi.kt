package com.myprogram.dsh_remote.data

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import org.json.JSONArray
import org.json.JSONObject

/** 网关请求错误，[kind] 供 UI 映射成中文提示。 */
class GatewayException(
    val kind: Kind,
    val httpCode: Int = 0,
    message: String? = null,
) : Exception(message ?: kind.name) {
    enum class Kind { Unreachable, Unauthorized, ProtocolMismatch, Http, BadResponse }
}

/**
 * /api/v1 网关客户端（docs/PROTOCOL.md）。
 *
 * 只做同步阻塞调用，必须放在 Dispatchers.IO 上执行；
 * SSE 长连接由 [NotificationWatchService] 单独持有。
 */
object GatewayApi {

    const val PROTOCOL_VERSION = 1
    private const val CONNECT_TIMEOUT_MS = 6_000
    private const val READ_TIMEOUT_MS = 15_000

    data class Health(
        val ok: Boolean,
        val name: String,
        val version: String,
        val protocol: Int,
        val hostName: String,
        val requiresToken: Boolean,
        /** 服务端可选诊断提示（lanIsolationHint / subnetMismatchHint / loopbackOnlyHint / noLanAddressHint） */
        val hints: List<String>,
    )

    data class ServerInfo(
        val name: String,
        val hostName: String,
        val version: String,
        val protocol: Int,
        val features: JSONObject,
        val limits: JSONObject,
        val raw: JSONObject,
    )

    fun health(
        baseUrl: String,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): Health {
        val conn = open("GET", "$baseUrl/api/v1/health", connectTimeoutMs = connectTimeoutMs, readTimeoutMs = readTimeoutMs)
        val (code, body) = readResponse(conn)
        ensureOk(code, body)
        val json = parseJson(body)
        return Health(
            ok = json.optBoolean("ok", false),
            name = json.optString("name"),
            version = json.optString("version"),
            protocol = json.optInt("protocol", 0),
            hostName = json.optString("hostName"),
            requiresToken = json.optBoolean("requiresToken", true),
            hints = readHints(json),
        )
    }

    fun server(
        config: PairingConfig,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): ServerInfo {
        val conn = open(
            "GET",
            "${config.baseUrl}/api/v1/server",
            config,
            connectTimeoutMs = connectTimeoutMs,
            readTimeoutMs = readTimeoutMs,
        )
        val (code, body) = readResponse(conn)
        ensureOk(code, body)
        val json = parseJson(body)
        return ServerInfo(
            name = json.optString("name"),
            hostName = json.optString("hostName"),
            version = json.optString("version"),
            protocol = json.optInt("protocol", PROTOCOL_VERSION),
            features = json.optJSONObject("features") ?: JSONObject(),
            limits = json.optJSONObject("limits") ?: JSONObject(),
            raw = json,
        )
    }

    /**
     * `GET /sessions` 列表快照（含每个会话的 `lastPreview` / `lastRole`）。
     *
     * 通知服务收到 `turn ended` 时，SSE 的 `sessions`/`session` 快照通常还在节流窗口里
     * （宿主 500ms 后才推），因此用它补拉一次最新预览，保证通知正文是本轮回复内容。
     */
    fun sessions(
        config: PairingConfig,
        connectTimeoutMs: Int = 1_500,
        readTimeoutMs: Int = 2_500,
    ): JSONObject {
        val conn = open(
            "GET",
            "${config.baseUrl}/api/v1/sessions",
            config,
            connectTimeoutMs = connectTimeoutMs,
            readTimeoutMs = readTimeoutMs,
        )
        val (code, body) = readResponse(conn)
        ensureOk(code, body)
        return parseJson(body)
    }

    /** 在桌面面板设备列表登记本机；失败不致命（老网关可能没有该路由）。 */
    fun registerDevice(
        config: PairingConfig,
        connectTimeoutMs: Int = 3_000,
        readTimeoutMs: Int = 3_000,
    ): Boolean {
        return try {
            val payload = JSONObject()
                .put("id", config.deviceId)
                .put("name", config.deviceName)
                .put("platform", "android")
                .toString()
                .toByteArray(Charsets.UTF_8)
            val conn = open(
                "POST",
                "${config.baseUrl}/api/v1/devices",
                config,
                payload,
                connectTimeoutMs = connectTimeoutMs,
                readTimeoutMs = readTimeoutMs,
            )
            val (code, body) = readResponse(conn)
            ensureOk(code, body)
            true
        } catch (_: Exception) {
            false
        }
    }

    /** 打开 SSE 长连接（调用方负责读取与关闭）。 */
    fun openEventStream(config: PairingConfig): HttpURLConnection {
        val tokenParam = URLEncoder.encode(config.token, "UTF-8")
        // 注意：open() 不会建立连接，下面这些请求头必须在第一次 getResponseCode()/getInputStream() 之前设置。
        val conn = open("GET", "${config.baseUrl}/api/v1/events?token=$tokenParam&archived=0", config)
        conn.setRequestProperty("Accept", "text/event-stream")
        conn.setRequestProperty("Cache-Control", "no-cache")
        // 45s：比 40s 空闲看门狗略大，作为看门狗被系统调度延迟时的 socket 兜底
        conn.readTimeout = SsePolicy.READ_TIMEOUT_MS.toInt()
        try {
            val code = conn.responseCode // 首次访问响应码才真正建连
            if (code != HttpURLConnection.HTTP_OK) {
                val body = runCatching {
                    conn.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
                }.getOrDefault("")
                throw GatewayException(
                    kind = if (code == 401) GatewayException.Kind.Unauthorized else GatewayException.Kind.Http,
                    httpCode = code,
                    message = errorMessage(body).ifEmpty { "HTTP $code" },
                )
            }
            return conn
        } catch (e: GatewayException) {
            conn.disconnect()
            throw e
        } catch (e: IOException) {
            conn.disconnect()
            throw GatewayException(GatewayException.Kind.Unreachable, message = e.message)
        } catch (e: Exception) {
            conn.disconnect()
            throw e
        }
    }

    /** 订阅会话（通知服务用，追加会话级 turn 等事件；见 PROTOCOL §3.3）。 */
    fun watch(config: PairingConfig, sessionIds: List<String>): Boolean {
        val payload = JSONObject()
            .put("sessionIds", JSONArray(sessionIds))
            .toString()
            .toByteArray(Charsets.UTF_8)
        val conn = open("POST", "${config.baseUrl}/api/v1/watch", config, payload)
        val (code, body) = readResponse(conn)
        ensureOk(code, body)
        return true
    }

    /** 供上传等模块复用的鉴权头。 */
    fun applyHeaders(conn: HttpURLConnection, config: PairingConfig) {
        conn.setRequestProperty("Authorization", "Bearer ${config.token}")
        conn.setRequestProperty("X-Dsh-Device-Id", config.deviceId)
        if (config.deviceName.isNotEmpty()) {
            conn.setRequestProperty("X-Dsh-Device-Name", URLEncoder.encode(config.deviceName, "UTF-8"))
        }
    }

    // ---- 底层 HTTP ----

    private fun open(
        method: String,
        url: String,
        config: PairingConfig? = null,
        body: ByteArray? = null,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): HttpURLConnection {
        val conn = try {
            (URL(url).openConnection() as HttpURLConnection)
        } catch (e: IOException) {
            throw GatewayException(GatewayException.Kind.Unreachable, message = e.message)
        }
        conn.requestMethod = method
        conn.connectTimeout = connectTimeoutMs
        conn.readTimeout = readTimeoutMs
        conn.useCaches = false
        conn.instanceFollowRedirects = true
        conn.setRequestProperty("Accept", "application/json")
        conn.setRequestProperty("User-Agent", "DshRemote-Android/${android.os.Build.VERSION.SDK_INT}")
        if (config != null) applyHeaders(conn, config)
        if (body != null) {
            conn.doOutput = true
            conn.setFixedLengthStreamingMode(body.size)
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            try {
                conn.outputStream.use { it.write(body) }
            } catch (e: IOException) {
                conn.disconnect()
                throw GatewayException(GatewayException.Kind.Unreachable, message = e.message)
            }
        }
        // 不在这里 connect()：GET 由调用方设置完最后一个请求头后，用 getResponseCode()/getInputStream() 触发建连。
        return conn
    }

    /** 读取 /health 里的可选诊断提示（服务端可能与 health 一起下发）。 */
    private fun readHints(json: JSONObject): List<String> {
        val hints = linkedSetOf<String>()
        val objectHints = json.optJSONObject("hints")
        if (objectHints != null) {
            for (key in listOf("lanIsolationHint", "subnetMismatchHint", "loopbackOnlyHint", "noLanAddressHint")) {
                objectHints.optString(key).trim().takeIf { it.isNotEmpty() }?.let { hints.add(it) }
            }
            val array = objectHints.optJSONArray("hints")
            if (array != null) {
                for (i in 0 until array.length()) {
                    array.optString(i).trim().takeIf { it.isNotEmpty() }?.let { hints.add(it) }
                }
            }
        }
        for (key in listOf("lanIsolationHint", "subnetMismatchHint", "loopbackOnlyHint", "noLanAddressHint")) {
            json.optString(key).trim().takeIf { it.isNotEmpty() }?.let { hints.add(it) }
        }
        return hints.toList()
    }

    private fun readResponse(conn: HttpURLConnection): Pair<Int, String> {
        return try {
            val code = conn.responseCode
            val stream = if (code >= 400) conn.errorStream else conn.inputStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            code to body
        } catch (e: IOException) {
            throw GatewayException(GatewayException.Kind.Unreachable, message = e.message)
        } finally {
            conn.disconnect()
        }
    }

    private fun ensureOk(code: Int, body: String) {
        if (code in 200..299) return
        val message = errorMessage(body)
        throw when (code) {
            401 -> GatewayException(GatewayException.Kind.Unauthorized, code, message.ifEmpty { "unauthorized" })
            else -> GatewayException(GatewayException.Kind.Http, code, message.ifEmpty { "HTTP $code" })
        }
    }

    private fun errorMessage(body: String): String {
        if (body.isBlank()) return ""
        return try {
            JSONObject(body).optJSONObject("error")?.optString("message").orEmpty()
        } catch (_: Exception) {
            ""
        }
    }

    private fun parseJson(body: String): JSONObject {
        return try {
            JSONObject(body)
        } catch (_: Exception) {
            throw GatewayException(GatewayException.Kind.BadResponse, message = "invalid json")
        }
    }
}
