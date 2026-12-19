package com.myprogram.dsh_remote.data

import java.net.Inet4Address
import java.net.InetAddress
import java.net.URI

/** 纯 JVM 的网络地址工具（便于单元测试）。 */
object NetAddress {

    /** 本机一个 IPv4 接口地址（地址 + 前缀长度），例如 192.168.0.122 / 24。 */
    data class Ipv4Subnet(val address: String, val prefixLength: Int)

    /** 把点分十进制 IPv4 解析为 32 位整数；非法返回 null。 */
    private fun parseIpv4(ip: String): Int? {
        val parts = ip.trim().split('.')
        if (parts.size != 4) return null
        var value = 0
        for (part in parts) {
            if (part.isEmpty() || part.length > 3) return null
            val octet = part.toIntOrNull() ?: return null
            if (octet !in 0..255) return null
            value = (value shl 8) or octet
        }
        return value
    }

    /**
     * 从 http(s) URL 里取出 IPv4 主机地址；非法或非 IPv4 返回 null。
     * 例：`http://192.168.0.133:8765` → `192.168.0.133`。
     */
    fun urlHost(url: String): String? {
        val raw = url.trim()
        if (raw.isEmpty()) return null
        return try {
            val uri = URI(raw)
            val host = uri.host ?: return null
            if (parseIpv4(host) == null) null else host
        } catch (_: Exception) {
            null
        }
    }

    /**
     * 主机是否落在给定 IPv4 子网内（按网络地址比较）。
     * 例：inSubnet("192.168.0.133", Ipv4Subnet("192.168.0.122", 24)) → true。
     */
    fun inSubnet(host: String, subnet: Ipv4Subnet): Boolean {
        if (subnet.prefixLength !in 1..30) return false
        val hostValue = parseIpv4(host) ?: return false
        val subnetValue = parseIpv4(subnet.address) ?: return false
        val mask = (-1 shl (32 - subnet.prefixLength))
        return (hostValue and mask) == (subnetValue and mask)
    }

    /**
     * URL 的主机是否在当前手机的 IPv4 子网里。
     *
     * 电脑旧 IP（例如手机热点时期的 192.168.2.x）在回到家里 Wi-Fi（192.168.0.x）后
     * 根本不可达；逐个探测只会浪费数秒并把旧地址显示在重连提示上。子网列表为空
     * （无法枚举网卡/单测）时不启用过滤，保持兼容。
     *
     * @param url 候选网关地址
     * @param subnets 当前手机的 IPv4 接口地址；为空表示不过滤
     * @returns 是否应尝试这个地址
     */
    fun isInAnySubnet(url: String, subnets: List<Ipv4Subnet>): Boolean {
        if (subnets.isEmpty()) return true
        val host = urlHost(url) ?: return false
        return subnets.any { inSubnet(host, it) }
    }

    /**
     * 由 IPv4 地址 + 前缀长度计算子网广播地址；非法输入返回 null。
     * 例：192.168.0.105 /24 → 192.168.0.255
     */
    fun computeBroadcast(ip: String, prefixLength: Int): String? {
        if (prefixLength !in 1..30) return null
        val inet = runCatching { InetAddress.getByName(ip) }.getOrNull() as? Inet4Address ?: return null
        val bytes = inet.address
        if (bytes.size != 4) return null
        val ipInt = ((bytes[0].toInt() and 0xFF) shl 24) or
            ((bytes[1].toInt() and 0xFF) shl 16) or
            ((bytes[2].toInt() and 0xFF) shl 8) or
            (bytes[3].toInt() and 0xFF)
        val mask = (-1 shl (32 - prefixLength))
        val broadcast = ipInt or mask.inv()
        return "%d.%d.%d.%d".format(
            (broadcast ushr 24) and 0xFF,
            (broadcast ushr 16) and 0xFF,
            (broadcast ushr 8) and 0xFF,
            broadcast and 0xFF,
        )
    }
}
