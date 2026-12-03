package com.myprogram.dsh_remote.data

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Log
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import org.json.JSONObject

/** 选中待上传的文件元信息。 */
data class PickedFile(
    val uri: Uri,
    val name: String,
    val mime: String?,
    val size: Long,
)

private const val TAG = "DshRemoteUpload"

/**
 * 附件上传（docs/PROTOCOL.md §4.1）：POST 原始字节到 /api/v1/uploads。
 * 不依赖 multipart，可带进度回调。
 */
object UploadClient {

    private const val MAX_BUFFER = 256 * 1024

    fun describe(context: Context, uri: Uri): PickedFile {
        var name: String? = null
        var size = -1L
        try {
            context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameIndex >= 0) name = cursor.getString(nameIndex)
                    val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex)
                }
            }
        } catch (_: Exception) {
            // 部分 provider 不支持查询，用 URI 猜测
        }
        val mime = runCatching { context.contentResolver.getType(uri) }.getOrNull()
        val safeName = name?.takeIf { it.isNotBlank() }
            ?: uri.lastPathSegment?.substringAfterLast('/')?.ifBlank { null }
            ?: "file"
        return PickedFile(uri = uri, name = safeName, mime = mime, size = size)
    }

    /**
     * 上传单个文件，返回服务器 attachment JSON 对象。
     * [onProgress] 在 IO 线程回调（已上传字节数, 总字节数，未知时为 -1）。
     */
    fun upload(
        context: Context,
        config: PairingConfig,
        file: PickedFile,
        kind: String,
        onProgress: ((Long, Long) -> Unit)? = null,
    ): JSONObject {
        val encodedName = URLEncoder.encode(file.name, "UTF-8")
        val mediaType = file.mime ?: "application/octet-stream"
        val encodedType = URLEncoder.encode(mediaType, "UTF-8")
        val url = "${config.baseUrl}/api/v1/uploads?name=$encodedName&kind=$kind&mediaType=$encodedType"
        val total = file.size
        if (total > 0 && total > MAX_UPLOAD_BYTES_SOFT_CHECK) {
            throw GatewayException(
                GatewayException.Kind.Http,
                httpCode = 413,
                message = "file too large",
            )
        }
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 10_000
            readTimeout = 120_000
            useCaches = false
            doOutput = true
            setRequestProperty("Content-Type", "application/octet-stream")
            setRequestProperty("Accept", "application/json")
            GatewayApi.applyHeaders(this, config)
            if (total > 0) setFixedLengthStreamingMode(total) else setChunkedStreamingMode(MAX_BUFFER)
        }
        try {
            val input = context.contentResolver.openInputStream(file.uri)
                ?: throw GatewayException(GatewayException.Kind.BadResponse, message = "无法读取文件")
            input.use { source ->
                conn.outputStream.use { sink ->
                    val buffer = ByteArray(64 * 1024)
                    var uploaded = 0L
                    var lastReported = 0L
                    while (true) {
                        val read = source.read(buffer)
                        if (read < 0) break
                        sink.write(buffer, 0, read)
                        uploaded += read
                        if (onProgress != null && uploaded - lastReported >= MAX_BUFFER) {
                            lastReported = uploaded
                            onProgress(uploaded, total)
                        }
                    }
                    sink.flush()
                    if (onProgress != null) onProgress(uploaded, if (total > 0) total else uploaded)
                }
            }
            val code = conn.responseCode
            val body = (if (code >= 400) conn.errorStream else conn.inputStream)
                ?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                val message = runCatching {
                    JSONObject(body).optJSONObject("error")?.optString("message").orEmpty()
                }.getOrNull().orEmpty()
                throw GatewayException(
                    kind = if (code == 401) GatewayException.Kind.Unauthorized else GatewayException.Kind.Http,
                    httpCode = code,
                    message = message.ifEmpty { "HTTP $code" },
                )
            }
            val json = JSONObject(body)
            val attachment = json.optJSONObject("attachment")
                ?: throw GatewayException(GatewayException.Kind.BadResponse, message = "响应缺少 attachment")
            Log.i(
                TAG,
                "uploaded name=${file.name} size=${file.size} kind=$kind id=${attachment.optString("id")}",
            )
            return attachment
        } catch (e: GatewayException) {
            throw e
        } catch (e: IOException) {
            throw GatewayException(GatewayException.Kind.Unreachable, message = e.message)
        } finally {
            conn.disconnect()
        }
    }

    /** 与 PROTOCOL limits.maxUploadBytes 默认值一致；超限时服务器也会拒绝。 */
    private const val MAX_UPLOAD_BYTES_SOFT_CHECK = 64L * 1024 * 1024
}
