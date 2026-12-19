package com.myprogram.dsh_remote

import com.myprogram.dsh_remote.data.LanSweep
import com.myprogram.dsh_remote.data.NetAddress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 同网段 TCP 兜底发现（UDP 广播收不到回包时的备用路径）的纯 JVM 单元测试。 */
class LanSweepTest {

    @Test
    fun enumeratesOwn24SubnetWithoutSelf() {
        val hosts = LanSweep.candidateHosts(listOf(NetAddress.Ipv4Subnet("192.168.0.122", 24)))
        assertEquals(253, hosts.size)
        assertEquals("192.168.0.1", hosts.first())
        assertEquals("192.168.0.254", hosts.last())
        assertTrue(hosts.contains("192.168.0.133"))
        assertFalse("本机地址不需要探测", hosts.contains("192.168.0.122"))
    }

    @Test
    fun dedupesAndCapsOverlappingSubnets() {
        val hosts = LanSweep.candidateHosts(
            listOf(
                NetAddress.Ipv4Subnet("192.168.0.122", 24),
                NetAddress.Ipv4Subnet("192.168.0.133", 24),
                NetAddress.Ipv4Subnet("10.0.5.20", 24),
                NetAddress.Ipv4Subnet("172.16.9.8", 24),
            ),
        )
        assertEquals(512, hosts.size)
        assertEquals(hosts.size, hosts.distinct().size)
        // 两个 192.168.0.x 地址不会让同一网段重复扫两遍，且两个本机地址都会跳过
        assertEquals(252, hosts.count { it.startsWith("192.168.0.") })
    }

    @Test
    fun returnsEmptyWhenNoLanInterface() {
        assertTrue(LanSweep.candidateHosts(emptyList()).isEmpty())
    }
}
