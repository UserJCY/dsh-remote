package com.myprogram.dsh_remote

import com.myprogram.dsh_remote.data.PairingParser
import java.net.URLEncoder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertNotNull
import org.junit.Test

/** 配对二维码/地址解析的纯 JVM 单元测试（无 Android 依赖）。 */
class PairingParserTest {

    @Test
    fun normalizesBareAddress() {
        assertEquals("http://192.168.0.133:8765", PairingParser.normalizeBaseUrl("192.168.0.133:8765"))
        assertEquals("http://192.168.0.133:8765", PairingParser.normalizeBaseUrl(" http://192.168.0.133:8765/ "))
    }

    @Test
    fun keepsPathButStripsTrailingSlash() {
        assertEquals("http://example:8765/m", PairingParser.normalizeBaseUrl("http://example:8765/m/"))
    }

    @Test
    fun rejectsInvalidAddresses() {
        assertNull(PairingParser.normalizeBaseUrl(""))
        assertNull(PairingParser.normalizeBaseUrl("   "))
        assertNull(PairingParser.normalizeBaseUrl("http://"))
        assertNull(PairingParser.normalizeBaseUrl("ftp://192.168.0.1"))
    }

    @Test
    fun parsesLegacyPairLink() {
        val payload = PairingParser.parsePairLink(
            "dshremote://pair?v=1&u=http%3A%2F%2F192.168.0.133%3A8765&t=tok123&n=Lenovo",
        )
        assertNotNull(payload)
        assertEquals("http://192.168.0.133:8765", payload!!.baseUrl)
        assertEquals("tok123", payload.token)
        assertEquals("Lenovo", payload.hostName)
        assertEquals(listOf("http://192.168.0.133:8765"), payload.candidateUrls)
    }

    @Test
    fun parsesCommaSeparatedUrls() {
        val urls = URLEncoder.encode(
            "http://10.0.0.5:8765,http://192.168.0.133:8765",
            "UTF-8",
        )
        val payload = PairingParser.parsePairLink(
            "dshremote://pair?v=1&u=http%3A%2F%2F192.168.0.133%3A8765&urls=$urls&t=tok&n=Lenovo",
        )
        assertNotNull(payload)
        assertEquals("http://192.168.0.133:8765", payload!!.baseUrl)
        assertEquals(
            listOf("http://192.168.0.133:8765", "http://10.0.0.5:8765"),
            payload.candidateUrls,
        )
    }

    @Test
    fun parsesRepeatedUrlsParams() {
        val payload = PairingParser.parsePairLink(
            "dshremote://pair?v=1&u=http%3A%2F%2F192.168.0.133%3A8765" +
                "&urls=http%3A%2F%2F10.0.0.5%3A8765" +
                "&urls=http%3A%2F%2F192.168.0.200%3A8765&t=tok",
        )
        assertNotNull(payload)
        assertEquals(
            listOf(
                "http://192.168.0.133:8765",
                "http://10.0.0.5:8765",
                "http://192.168.0.200:8765",
            ),
            payload!!.candidateUrls,
        )
    }

    @Test
    fun parsesJsonArrayStyleUrls() {
        val urls = URLEncoder.encode(
            "[\"http://10.0.0.5:8765\",\"http://192.168.0.133:8765\"]",
            "UTF-8",
        )
        val payload = PairingParser.parsePairLink(
            "dshremote://pair?v=1&u=http%3A%2F%2F192.168.0.133%3A8765&urls=$urls&t=tok",
        )
        assertNotNull(payload)
        assertEquals(
            listOf("http://192.168.0.133:8765", "http://10.0.0.5:8765"),
            payload!!.candidateUrls,
        )
    }

    @Test
    fun fallsBackToUrlsWhenNoPreferredUrl() {
        val payload = PairingParser.parsePairLink(
            "dshremote://pair?v=1&urls=http%3A%2F%2F192.168.0.133%3A8765&t=tok",
        )
        assertNotNull(payload)
        assertEquals("http://192.168.0.133:8765", payload!!.baseUrl)
    }

    @Test
    fun rejectsInvalidPairLinks() {
        assertNull(PairingParser.parsePairLink("https://example.com/m/"))
        assertNull(
            PairingParser.parsePairLink(
                "dshremote://pair?v=2&u=http%3A%2F%2F192.168.0.133%3A8765&t=tok",
            ),
        )
        assertNull(PairingParser.parsePairLink("dshremote://pair?v=1&u=http%3A%2F%2Fa%3A8765"))
    }

    @Test
    fun normalizeCandidatesKeepsOrderAndDeduplicates() {
        val result = PairingParser.normalizeCandidates(
            "http://192.168.0.133:8765",
            listOf("http://192.168.0.133:8765", "http://10.0.0.5:8765", "bad host"),
        )
        assertEquals(
            listOf("http://192.168.0.133:8765", "http://10.0.0.5:8765"),
            result,
        )
    }

    @Test
    fun splitAddressesHandlesCommaAndWhitespace() {
        assertEquals(
            listOf("a", "b", "c"),
            PairingParser.splitAddresses(" a,b\nc "),
        )
    }
}
