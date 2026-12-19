package com.myprogram.dsh_remote.data

import android.content.Context
import android.util.Log
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * 局域网 TCP 兜底发现：并发探测手机所在 /24 网段内网关端口的 `/api/v1/health`。
 *
 * 为什么需要它：UDP 广播发现依赖路由器转发定向广播，部分 Wi-Fi / 手机系统
 * （例如本次实测的小米 HyperOS + TP-Link 5G）下手机的 UDP 广播收不到回包，
 * 于是电脑 DHCP 换 IP 或从手机热点切回家里 Wi-Fi 后，App 永远只能重试旧地址。
 * TCP 单播到电脑是通的，扫描同网段 254 个地址只需要 1–2 秒，作为 UDP 的并行兜底。
 *
 * 只访问固定的网关端口 8765；只接受 `name=dsh-remote` 且 `protocol=1` 的健康响应；
 * 不做任何写入，也不携带配对令牌（真的匹配到以后由 GatewayResolver 用令牌校验）。
 */
object LanSweep {

    private const val TAG = "LanSweep"
    private const val GATEWAY_PORT = 8765
    private const val SWEEP_THREADS = 48
    private const val MAX_HOSTS = 512
    private const val CONNECT_TIMEOUT_MS = 300
    private const val READ_TIMEOUT_MS = 500
    private const val SWEEP_TIMEOUT_MS = 2_800L
    private const val MAX_RESPONSE_CHARS = 4_096

    /**
     * 候选主机：每个本机 IPv4 所在 /24 的 1..254（跳过本机地址），去重后最多 [MAX_HOSTS] 个。
     * 纯 JVM 逻辑，方便单测。
     */
    fun candidateHosts(localSubnets: List<NetAddress.Ipv4Subnet>): List<String> {
        val own = localSubnets.mapNotNull { NetAddress.urlHost("http://${it.address}") }.toSet()
        val result = LinkedHashSet<String>()
        for (subnet in localSubnets) {
            val host = NetAddress.urlHost("http://${subnet.address}") ?: continue
            val parts = host.split('.')
            if (parts.size != 4) continue
            val prefix = "${parts[0]}.${parts[1]}.${parts[2]}"
            for (last in 1..254) {
                val candidate = "$prefix.$last"
                if (candidate in own) continue
                result.add(candidate)
                if (result.size >= MAX_HOSTS) return result.toList()
            }
        }
        return result.toList()
    }

    /**
     * 探测一个地址的网关健康端点；命中返回 `http://host:8765`，否则 null。
     * 超时很短：未使用的地址快速失败，不能拖住整轮扫描。
     */
    private fun probeHost(host: String): String? {
        val url = "http://$host:$GATEWAY_PORT/api/v1/health"
        val conn = try {
            URL(url).openConnection() as HttpURLConnection
        } catch (_: Exception) {
            return null
        }
        return try {
            conn.connectTimeout = CONNECT_TIMEOUT_MS
            conn.readTimeout = READ_TIMEOUT_MS
            conn.requestMethod = "GET"
            conn.useCaches = false
            conn.instanceFollowRedirects = false
            conn.setRequestProperty("Accept", "application/json")
            conn.setRequestProperty("Connection", "close")
            if (conn.responseCode != 200) return null
            val text = conn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                val buffer = CharArray(MAX_RESPONSE_CHARS)
                val count = reader.read(buffer)
                if (count <= 0) "" else String(buffer, 0, count)
            }
            val json = JSONObject(text)
            if (json.optString("name") == "dsh-remote" && json.optInt("protocol", 0) == GatewayApi.PROTOCOL_VERSION) {
                "http://$host:$GATEWAY_PORT"
            } else {
                null
            }
        } catch (_: Exception) {
            null
        } finally {
            runCatching { conn.disconnect() }
        }
    }

    /**
     * 扫描当前 Wi-Fi / 以太网所在 /24 网段，返回命中 `/api/v1/health` 的网关 URL。
     * 没有局域网接口（例如只开了移动数据）时直接返回空。
     */
    suspend fun scan(context: Context, timeoutMs: Long = SWEEP_TIMEOUT_MS): List<String> =
        withContext(Dispatchers.IO) {
            val subnets = runCatching { LanDiscovery.localLanIpv4Subnets(context) }
                .getOrDefault(emptyList())
            if (subnets.isEmpty()) return@withContext emptyList()
            val hosts = candidateHosts(subnets)
            if (hosts.isEmpty()) return@withContext emptyList()
            val startedAt = System.currentTimeMillis()
            val pool = Executors.newFixedThreadPool(
                SWEEP_THREADS.coerceAtMost(hosts.size),
                { runnable ->
                    Thread(runnable, "dsh-lan-sweep").apply { isDaemon = true }
                },
            )
            try {
                val tasks = hosts.map { host -> Callable { probeHost(host) } }
                val futures = pool.invokeAll(tasks, timeoutMs, TimeUnit.MILLISECONDS)
                val found = futures.mapNotNull { future ->
                    runCatching { if (future.isCancelled) null else future.get() }.getOrNull()
                }.distinct()
                Log.i(
                    TAG,
                    "sweep done subnets=${subnets.joinToString(",") { "${it.address}/${it.prefixLength}" }} " +
                        "hosts=${hosts.size} found=${found.size} elapsed=${System.currentTimeMillis() - startedAt}ms " +
                        "urls=${found.joinToString(",")}",
                )
                found
            } catch (e: Exception) {
                Log.w(TAG, "sweep failed: ${e.javaClass.simpleName}: ${e.message}")
                emptyList()
            } finally {
                pool.shutdownNow()
            }
        }

    /**
     * UDP 广播发现 + TCP 网段扫描并行执行，合并去重后返回。
     * 实测手机 UDP 广播收不到回包时，TCP 扫描仍能找到电脑；两者都通时结果相同会去重。
     *
     * @param context Android Context
     * @param udpTimeoutMs UDP 广播等待时长
     * @param udpGraceMs 收到首包后的宽限时间
     * @returns 发现到的网关列表（UDP 结果带 hostName；扫描结果 hostName 为空，由探测阶段补全）
     */
    suspend fun discoverGateways(
        context: Context,
        udpTimeoutMs: Long,
        udpGraceMs: Long,
    ): List<DiscoveredGateway> = coroutineScope {
        val udpDeferred = async { LanDiscovery.discover(context, udpTimeoutMs, udpGraceMs) }
        val sweepDeferred = async { scan(context) }
        val udp = runCatching { udpDeferred.await() }.getOrDefault(emptyList())
        val swept = runCatching { sweepDeferred.await() }.getOrDefault(emptyList())
        val merged = LinkedHashMap<String, DiscoveredGateway>()
        for (gateway in udp) {
            val key = gateway.urls.firstOrNull() ?: gateway.hostName
            val previous = merged[key]
            merged[key] = if (previous == null) {
                gateway
            } else {
                previous.copy(urls = (previous.urls + gateway.urls).distinct())
            }
        }
        for (url in swept) {
            val previous = merged[url]
            if (previous == null) {
                merged[url] = DiscoveredGateway(hostName = "", urls = listOf(url))
            }
        }
        merged.values.toList()
    }
}
