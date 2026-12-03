package com.myprogram.dsh_remote

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.myprogram.dsh_remote.data.LanDiscovery
import com.myprogram.dsh_remote.data.NetAddress
import com.myprogram.dsh_remote.data.PairingParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 局域网发现相关的设备端测试（UDP 发现依赖 ConnectivityManager/org.json）。 */
@RunWith(AndroidJUnit4::class)
class LanDiscoveryInstrumentedTest {

    private val context: Context
        get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun parsesGatewayReplyJson() {
        val gateway = LanDiscovery.parseReply(
            "{\"protocol\":1,\"name\":\"dsh-remote\",\"version\":\"0.1.0\"," +
                "\"hostName\":\"JERRY-PC\",\"urls\":[\"http://192.168.0.133:8765\",\"http://10.0.0.5:8765\"]}",
        )
        assertNotNull(gateway)
        assertEquals("JERRY-PC", gateway!!.hostName)
        assertEquals(2, gateway.urls.size)
        assertEquals("http://192.168.0.133:8765", gateway.urls[0])
    }

    @Test
    fun ignoresGarbageReplies() {
        assertNull(LanDiscovery.parseReply("hello"))
        assertNull(LanDiscovery.parseReply("{}"))
        assertNull(LanDiscovery.parseReply("{\"protocol\":1,\"name\":\"other\"}"))
    }

    @Test
    fun broadcastTargetsContainGlobalBroadcast() {
        val targets = LanDiscovery.broadcastTargets(context)
        assertTrue(targets.contains("255.255.255.255"))
        // 枚举到的网卡广播地址都是合法 IPv4
        targets.filter { it != "255.255.255.255" }.forEach { target ->
            assertNotNull(NetAddress.computeBroadcast("192.168.0.2", 24))
            assertTrue(Regex("^\\d{1,3}(\\.\\d{1,3}){3}$").matches(target))
        }
    }

    @Test
    fun pairLinkCandidatesParseOnDevice() {
        val payload = PairingParser.parsePairLink(
            "dshremote://pair?v=1&u=http%3A%2F%2F192.168.0.133%3A8765" +
                "&urls=http%3A%2F%2F192.168.0.133%3A8765%2Chttp%3A%2F%2F10.0.0.5%3A8765&t=tok&n=PC",
        )
        assertNotNull(payload)
        assertEquals(
            listOf("http://192.168.0.133:8765", "http://10.0.0.5:8765"),
            payload!!.candidateUrls,
        )
    }
}
