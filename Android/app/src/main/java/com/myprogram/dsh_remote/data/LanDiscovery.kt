package com.myprogram.dsh_remote.data

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.SocketTimeoutException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.NetworkCapabilities
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/** UDP 发现到的一台电脑网关。 */
data class DiscoveredGateway(
    val hostName: String,
    val urls: List<String>,
    val version: String? = null,
)

/**
 * 局域网 UDP 发现（契约见 host-gateway）：
 * - 向 255.255.255.255:8766 与各网卡子网广播地址发 ASCII `DSH-REMOTE-DISCOVER/1`；
 * - 网关回复 JSON：`{"protocol":1,"name":"dsh-remote","version":"0.1.0","hostName":"…","urls":[…]}`
 * - 监听 1.6s，收集并按 hostName/url 去重。
 *
 * 说明：UDP 广播/单播回包不需要 MulticastLock（回复是单播）；只需要 INTERNET 权限。
 */
object LanDiscovery {

    const val DISCOVER_PORT = 8766
    const val REQUEST = "DSH-REMOTE-DISCOVER/1"
    private const val TAG = "LanDiscovery"
    private const val DEFAULT_TIMEOUT_MS = 1_600L
    private const val MAX_PACKET_BYTES = 4096

    suspend fun discover(
        context: Context,
        timeoutMs: Long = DEFAULT_TIMEOUT_MS,
        graceAfterFirstReplyMs: Long = 0,
    ): List<DiscoveredGateway> = withContext(Dispatchers.IO) {
        val targets = broadcastTargets(context)
        Log.i(TAG, "discover start targets=${targets.joinToString(",")}")
        val socket = try {
            DatagramSocket().apply { broadcast = true }
        } catch (e: Exception) {
            Log.w(TAG, "cannot open udp socket: ${e.javaClass.simpleName}: ${e.message}")
            return@withContext emptyList()
        }
        try {
            val payload = REQUEST.toByteArray(Charsets.US_ASCII)
            var sent = 0
            for (target in targets) {
                runCatching {
                    socket.send(
                        DatagramPacket(payload, payload.size, InetAddress.getByName(target), DISCOVER_PORT),
                    )
                    sent++
                }.onFailure {
                    Log.w(TAG, "send to $target failed: ${it.javaClass.simpleName}: ${it.message}")
                }
            }
            Log.i(TAG, "discover sent=$sent packets")

            val startAt = SystemClock.elapsedRealtime()
            val deadline = startAt + timeoutMs
            // 广播可能被路由器/省电策略丢包：首包后 250ms、700ms 各补发一轮（最多 3 轮）
            val resendDelays = longArrayOf(250L, 700L)
            var resendIndex = 0
            var firstReplyAt = 0L
            val byHost = LinkedHashMap<String, DiscoveredGateway>()
            val buffer = ByteArray(MAX_PACKET_BYTES)
            while (true) {
                val now = SystemClock.elapsedRealtime()
                // 连接门重连时不想等满 1.6s：收到第一个回包后再给一小段宽限就返回，
                // 既能快速连上，也给同一局域网里其它电脑留出回包时间。
                val effectiveDeadline = if (firstReplyAt > 0 && graceAfterFirstReplyMs > 0) {
                    minOf(deadline, firstReplyAt + graceAfterFirstReplyMs)
                } else {
                    deadline
                }
                if (now >= effectiveDeadline) break
                if (resendIndex < resendDelays.size && now - startAt >= resendDelays[resendIndex]) {
                    for (target in targets) {
                        runCatching {
                            socket.send(
                                DatagramPacket(payload, payload.size, InetAddress.getByName(target), DISCOVER_PORT),
                            )
                        }
                    }
                    resendIndex += 1
                }
                socket.soTimeout = (effectiveDeadline - now).coerceAtMost(300L).toInt().coerceAtLeast(1)
                val packet = DatagramPacket(buffer, buffer.size)
                try {
                    socket.receive(packet)
                } catch (_: SocketTimeoutException) {
                    continue
                } catch (e: Exception) {
                    Log.w(TAG, "receive failed: ${e.javaClass.simpleName}: ${e.message}")
                    break
                }
                val text = String(packet.data, packet.offset, packet.length, Charsets.UTF_8)
                val gateway = parseReply(text) ?: continue
                if (firstReplyAt == 0L) firstReplyAt = SystemClock.elapsedRealtime()
                val key = gateway.hostName.ifBlank { gateway.urls.firstOrNull() ?: "?" }
                val previous = byHost[key]
                byHost[key] = if (previous == null) {
                    gateway
                } else {
                    previous.copy(urls = (previous.urls + gateway.urls).distinct())
                }
            }
            val result = byHost.values.toList()
            Log.i(
                TAG,
                "discover done found=${result.size} " +
                    result.joinToString("; ") { "${it.hostName}=${it.urls.joinToString(",")}" },
            )
            result
        } finally {
            runCatching { socket.close() }
        }
    }

    /** 解析网关回复；非本协议 JSON 返回 null。 */
    fun parseReply(text: String): DiscoveredGateway? {
        val cleaned = text.trimEnd('\u0000', '\r', '\n', ' ')
        if (!cleaned.startsWith("{")) return null
        val json = runCatching { JSONObject(cleaned) }.getOrNull() ?: return null
        if (json.optString("name") != "dsh-remote" && json.optInt("protocol", 0) != 1) return null
        val hostName = json.optString("hostName").trim()
        val urls = mutableListOf<String>()
        val array = json.optJSONArray("urls")
        if (array != null) {
            for (i in 0 until array.length()) {
                val raw = array.optString(i).trim()
                if (raw.isNotEmpty()) {
                    PairingParser.normalizeBaseUrl(raw)?.let { if (!urls.contains(it)) urls.add(it) }
                }
            }
        } else {
            val raw = json.optString("urls").trim()
            if (raw.isNotEmpty()) {
                for (part in raw.split(',', ';', ' ', '\t')) {
                    PairingParser.normalizeBaseUrl(part.trim())?.let { if (!urls.contains(it)) urls.add(it) }
                }
            }
        }
        if (urls.isEmpty()) return null
        return DiscoveredGateway(
            hostName = hostName,
            urls = urls,
            version = json.optString("version").trim().ifEmpty { null },
        )
    }

    /** 广播目标：255.255.255.255 + 各 IPv4 网卡的子网广播地址。 */
    fun broadcastTargets(context: Context): List<String> {
        val targets = LinkedHashSet<String>()
        targets.add("255.255.255.255")
        runCatching {
            val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return@runCatching
            for (network in manager.allNetworks) {
                val props = manager.getLinkProperties(network) ?: continue
                if (props.interfaceName?.startsWith("lo") == true) continue
                for (linkAddress in props.linkAddresses) {
                    val address = linkAddress.address
                    if (address is Inet4Address) {
                        NetAddress.computeBroadcast(address.hostAddress ?: continue, linkAddress.prefixLength)
                            ?.let { targets.add(it) }
                    }
                }
            }
        }
        return targets.toList()
    }

    /**
     * 当前手机所有已启用网络的 IPv4 接口地址（地址 + 前缀长度）。
     *
     * 重连解析只应探测与手机处于同一 IPv4 子网的保存地址：电脑以前在手机热点网段
     * （192.168.2.x）的旧 IP，回到家里 Wi-Fi（192.168.0.x）后不可能直连。
     */
    fun localIpv4Subnets(context: Context): List<NetAddress.Ipv4Subnet> {
        return collectIpv4Subnets(context, lanOnly = false)
    }

    /**
     * 仅 Wi-Fi / 以太网 / USB 等局域网接口的 IPv4 子网（排除蜂窝网络）。
     * 用于 HTTP 网段扫描，避免在移动数据网段做无意义的 254 个地址探测。
     */
    fun localLanIpv4Subnets(context: Context): List<NetAddress.Ipv4Subnet> {
        return collectIpv4Subnets(context, lanOnly = true)
    }

    private fun collectIpv4Subnets(context: Context, lanOnly: Boolean): List<NetAddress.Ipv4Subnet> {
        val result = LinkedHashSet<NetAddress.Ipv4Subnet>()
        runCatching {
            val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return@runCatching
            for (network in manager.allNetworks) {
                if (lanOnly) {
                    val caps = manager.getNetworkCapabilities(network) ?: continue
                    if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) continue
                }
                val props = manager.getLinkProperties(network) ?: continue
                if (props.interfaceName?.startsWith("lo") == true) continue
                for (linkAddress in props.linkAddresses) {
                    val address = linkAddress.address
                    if (address is Inet4Address && !address.isLoopbackAddress && !address.isLinkLocalAddress) {
                        val host = address.hostAddress ?: continue
                        if (linkAddress.prefixLength in 1..30) {
                            result.add(NetAddress.Ipv4Subnet(host, linkAddress.prefixLength))
                        }
                    }
                }
            }
        }
        return result.toList()
    }

    /**
     * 由 LinkProperties 生成 IPv4 地址签名（排序后的 `地址/前缀` 列表），用于过滤
     * 系统在 DHCP 续租 / IPv6 RA / 路由变化时反复发送的 link-properties 回调。
     */
    fun ipv4Signature(props: LinkProperties?): String {
        if (props == null) return ""
        val parts = mutableListOf<String>()
        runCatching {
            for (linkAddress in props.linkAddresses) {
                val address = linkAddress.address
                if (address is Inet4Address && !address.isLoopbackAddress && !address.isLinkLocalAddress) {
                    val host = address.hostAddress ?: continue
                    parts.add("$host/${linkAddress.prefixLength}")
                }
            }
        }
        return parts.sorted().joinToString(",")
    }
}
