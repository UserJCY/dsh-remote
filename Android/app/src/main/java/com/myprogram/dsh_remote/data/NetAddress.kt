package com.myprogram.dsh_remote.data

import java.net.Inet4Address
import java.net.InetAddress

/** 纯 JVM 的网络地址工具（便于单元测试）。 */
object NetAddress {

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
