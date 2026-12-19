package com.myprogram.dsh_remote

import com.myprogram.dsh_remote.data.NetAddress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** 子网广播地址计算（局域网发现用）的单元测试。 */
class NetAddressTest {

    @Test
    fun computesClassCBroadcast() {
        assertEquals("192.168.0.255", NetAddress.computeBroadcast("192.168.0.105", 24))
    }

    @Test
    fun computesClassBBroadcast() {
        assertEquals("10.1.255.255", NetAddress.computeBroadcast("10.1.2.3", 16))
    }

    @Test
    fun computesSmallSubnetBroadcast() {
        assertEquals("192.168.0.7", NetAddress.computeBroadcast("192.168.0.6", 29))
    }

    @Test
    fun rejectsInvalidInput() {
        assertNull(NetAddress.computeBroadcast("192.168.0.1", 0))
        assertNull(NetAddress.computeBroadcast("192.168.0.1", 31))
        assertNull(NetAddress.computeBroadcast("not-an-ip", 24))
        assertNull(NetAddress.computeBroadcast("::1", 24))
    }

    // ---- 当前子网判断（重连时跳过旧网络候选地址） ----

    @Test
    fun extractsIpv4HostFromGatewayUrl() {
        assertEquals("192.168.0.133", NetAddress.urlHost("http://192.168.0.133:8765"))
        assertEquals("10.1.2.3", NetAddress.urlHost("https://10.1.2.3:8765/path"))
        assertNull(NetAddress.urlHost(""))
        assertNull(NetAddress.urlHost("not a url"))
        assertNull(NetAddress.urlHost("http://example.com:8765"))
    }

    @Test
    fun matchesHostsAgainstLocalSubnet() {
        val phone = NetAddress.Ipv4Subnet("192.168.0.122", 24)
        assertEquals(true, NetAddress.inSubnet("192.168.0.133", phone))
        assertEquals(false, NetAddress.inSubnet("192.168.2.37", phone))
        assertEquals(false, NetAddress.inSubnet("192.168.1.133", phone))
        // /16 时 192.168.2.37 与 192.168.0.133 同网段
        assertEquals(true, NetAddress.inSubnet("192.168.2.37", NetAddress.Ipv4Subnet("192.168.0.122", 16)))
        assertEquals(false, NetAddress.inSubnet("garbage", phone))
    }

    @Test
    fun filtersStaleCandidatesOutsideCurrentNetwork() {
        val phone = listOf(NetAddress.Ipv4Subnet("192.168.0.122", 24))
        assertEquals(true, NetAddress.isInAnySubnet("http://192.168.0.133:8765", phone))
        assertEquals(false, NetAddress.isInAnySubnet("http://192.168.2.37:8765", phone))
        // 无法枚举本机地址时不禁用候选（保持旧行为）
        assertEquals(true, NetAddress.isInAnySubnet("http://192.168.2.37:8765", emptyList()))
    }
}
