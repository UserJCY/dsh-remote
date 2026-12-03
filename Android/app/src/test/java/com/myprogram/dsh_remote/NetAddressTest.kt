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
}
