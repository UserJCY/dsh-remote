package com.myprogram.dsh_remote

import com.myprogram.dsh_remote.data.DiscoveredGateway
import com.myprogram.dsh_remote.data.GatewayResolver
import com.myprogram.dsh_remote.data.PairingConfig
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 网关解析（保存地址失效 → 局域网重新发现）的纯 JVM 单元测试。
 *
 * 电脑换了 DHCP 地址后 App 曾经只连旧地址，WebView 黑屏；这组用例锁住「自动重新发现」的行为。
 */
class GatewayResolverTest {

    private fun pairing(
        baseUrl: String,
        token: String = "tok",
        candidates: List<String> = emptyList(),
    ) = PairingConfig(
        baseUrl = baseUrl,
        token = token,
        deviceId = "dev",
        deviceName = "phone",
        candidateUrls = candidates,
    )

    @Test
    fun usesSavedAddressWhenItIsReachable() = runBlocking {
        var discovered = false
        val result = GatewayResolver.resolve(
            saved = pairing("http://192.168.0.133:8765"),
            discover = {
                discovered = true
                listOf(DiscoveredGateway("Lenovo", listOf("http://192.168.0.200:8765")))
            },
            probe = { _, _ -> GatewayResolver.Probe.Ok("Lenovo") },
        )
        assertTrue(result is GatewayResolver.Result.Ready)
        result as GatewayResolver.Result.Ready
        assertEquals("http://192.168.0.133:8765", result.config.baseUrl)
        assertFalse(result.changed)
        assertFalse(result.discoveryUsed)
        assertFalse("保存地址可用时不应广播发现", discovered)
        assertEquals("Lenovo", result.config.hostName)
    }

    @Test
    fun rediscoversWhenSavedAddressIsStale() = runBlocking {
        val stale = "http://192.168.2.20:8765"
        val current = "http://192.168.0.133:8765"
        val result = GatewayResolver.resolve(
            saved = pairing(stale),
            discover = { listOf(DiscoveredGateway("Lenovo", listOf(current))) },
            probe = { url, token ->
                if (url == current && token == "tok") {
                    GatewayResolver.Probe.Ok("Lenovo")
                } else {
                    GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.Unreachable)
                }
            },
        )
        assertTrue(result is GatewayResolver.Result.Ready)
        result as GatewayResolver.Result.Ready
        assertEquals(current, result.config.baseUrl)
        assertTrue(result.changed)
        assertTrue(result.discoveryUsed)
        assertEquals(stale, result.config.candidateUrls.first())
    }

    @Test
    fun reportsNotFoundWhenNoComputerIsDiscovered() = runBlocking {
        val result = GatewayResolver.resolve(
            saved = pairing("http://192.168.2.20:8765"),
            discover = { emptyList() },
            probe = { _, _ -> GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.Unreachable) },
        )
        assertTrue(result is GatewayResolver.Result.Failed)
        result as GatewayResolver.Result.Failed
        assertEquals(GatewayResolver.FailureKind.NotFound, result.kind)
        assertEquals(listOf("http://192.168.2.20:8765"), result.triedUrls)
        assertTrue(result.discoveredHosts.isEmpty())
    }

    @Test
    fun reportsUnauthorizedWhenDiscoveredComputerRejectsToken() = runBlocking {
        val result = GatewayResolver.resolve(
            saved = pairing("http://192.168.2.20:8765"),
            discover = {
                listOf(DiscoveredGateway("Lenovo", listOf("http://192.168.0.133:8765")))
            },
            probe = { _, _ -> GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.Unauthorized) },
        )
        assertTrue(result is GatewayResolver.Result.Failed)
        result as GatewayResolver.Result.Failed
        assertEquals(GatewayResolver.FailureKind.Unauthorized, result.kind)
        assertEquals(listOf("Lenovo"), result.discoveredHosts)
    }

    @Test
    fun reportsProtocolMismatch() = runBlocking {
        val result = GatewayResolver.resolve(
            saved = pairing("http://192.168.0.133:8765"),
            probe = { _, _ -> GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.ProtocolMismatch) },
        )
        assertTrue(result is GatewayResolver.Result.Failed)
        assertEquals(
            GatewayResolver.FailureKind.ProtocolMismatch,
            (result as GatewayResolver.Result.Failed).kind,
        )
    }

    @Test
    fun probesDiscoveredAddressOnlyOnce() = runBlocking {
        val current = "http://192.168.0.133:8765"
        val attempts = mutableListOf<String>()
        val result = GatewayResolver.resolve(
            saved = pairing(current),
            discover = {
                listOf(
                    DiscoveredGateway("Lenovo", listOf(current)),
                    DiscoveredGateway("Lenovo", listOf(current)),
                )
            },
            probe = { url, _ ->
                attempts.add(url)
                GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.Unreachable)
            },
        )
        assertTrue(result is GatewayResolver.Result.Failed)
        assertEquals(listOf(current), attempts)
    }

    @Test
    fun reportsProbeStagesInOrder() = runBlocking {
        val stages = mutableListOf<GatewayResolver.Stage>()
        val current = "http://192.168.0.133:8765"
        GatewayResolver.resolve(
            saved = pairing("http://192.168.2.20:8765"),
            discover = { listOf(DiscoveredGateway("Lenovo", listOf(current))) },
            probe = { url, _ ->
                if (url == current) {
                    GatewayResolver.Probe.Ok("Lenovo")
                } else {
                    GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.Unreachable)
                }
            },
            onStage = { stages.add(it) },
        )
        assertEquals(
            listOf(
                GatewayResolver.Stage.Connecting,
                GatewayResolver.Stage.Discovering,
                GatewayResolver.Stage.Trying(current),
            ),
            stages,
        )
    }

    @Test
    fun formatsAddressForUi() {
        assertEquals("192.168.0.133:8765", GatewayResolver.addressLabel("http://192.168.0.133:8765"))
        assertEquals("192.168.0.133:8765", GatewayResolver.addressLabel("http://192.168.0.133:8765/"))
    }

    @Test
    fun connectsToRecentlyPairedComputerAfterIpChange() = runBlocking {
        // 当前配对的电脑不在线；但另一台「配对过的电脑」换了 IP 在局域网里。
        val active = pairing("http://192.168.2.20:8765", token = "tokA")
        val other = pairing("http://192.168.2.30:8765", token = "tokB")
        val current = "http://192.168.0.133:8765"
        val result = GatewayResolver.resolve(
            saved = active,
            knownPairings = listOf(other),
            discover = { listOf(DiscoveredGateway("Lenovo", listOf(current))) },
            probe = { url, token ->
                if (url == current && token == "tokB") {
                    GatewayResolver.Probe.Ok("Lenovo")
                } else {
                    GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.Unreachable)
                }
            },
        )
        assertTrue(result is GatewayResolver.Result.Ready)
        result as GatewayResolver.Result.Ready
        assertEquals(current, result.config.baseUrl)
        assertEquals("tokB", result.config.token)
        assertEquals("Lenovo", result.config.hostName)
        assertTrue(result.changed)
        assertTrue(result.discoveryUsed)
    }

    @Test
    fun prefersActivePairingTokenWhenSeveralPairingsAreKnown() = runBlocking {
        val active = pairing("http://192.168.2.20:8765", token = "tokA")
        val other = pairing("http://192.168.2.30:8765", token = "tokB")
        val current = "http://192.168.0.133:8765"
        val result = GatewayResolver.resolve(
            saved = active,
            knownPairings = listOf(other),
            discover = { listOf(DiscoveredGateway("Lenovo", listOf(current))) },
            probe = { url, _ ->
                if (url == current) {
                    GatewayResolver.Probe.Ok("Lenovo")
                } else {
                    GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.Unreachable)
                }
            },
        )
        assertTrue(result is GatewayResolver.Result.Ready)
        result as GatewayResolver.Result.Ready
        // 两台电脑都能连时优先当前配对，不会莫名切到另一台。
        assertEquals("tokA", result.config.token)
        assertEquals(current, result.config.baseUrl)
    }

    @Test
    fun reportsUnauthorizedWhenNoKnownPairingMatchesDiscoveredComputer() = runBlocking {
        val active = pairing("http://192.168.2.20:8765", token = "tokA")
        val other = pairing("http://192.168.2.30:8765", token = "tokB")
        val result = GatewayResolver.resolve(
            saved = active,
            knownPairings = listOf(other),
            discover = {
                listOf(DiscoveredGateway("SomeOtherPc", listOf("http://192.168.0.133:8765")))
            },
            probe = { _, _ -> GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.Unauthorized) },
        )
        assertTrue(result is GatewayResolver.Result.Failed)
        result as GatewayResolver.Result.Failed
        assertEquals(GatewayResolver.FailureKind.Unauthorized, result.kind)
        assertEquals(listOf("SomeOtherPc"), result.discoveredHosts)
    }

    // ---- 当前子网过滤：不再逐个探测旧网络（手机热点）的候选 IP ----

    @Test
    fun skipsOutOfSubnetCandidatesAndUsesInSubnetCandidateDirectly() = runBlocking {
        val staleBase = "http://192.168.2.37:8765"
        val current = "http://192.168.0.133:8765"
        val attempts = mutableListOf<String>()
        val stages = mutableListOf<GatewayResolver.Stage>()
        var discovered = false
        val result = GatewayResolver.resolve(
            saved = pairing(
                staleBase,
                candidates = listOf("http://192.168.2.27:8765", current, "http://192.168.2.20:8765"),
            ),
            discover = {
                discovered = true
                emptyList()
            },
            probe = { url, _ ->
                attempts.add(url)
                if (url == current) {
                    GatewayResolver.Probe.Ok("Lenovo")
                } else {
                    GatewayResolver.Probe.Failed(GatewayResolver.FailureKind.Unreachable)
                }
            },
            acceptUrl = { it.contains("192.168.0.") },
            onStage = { stages.add(it) },
        )
        assertTrue(result is GatewayResolver.Result.Ready)
        result as GatewayResolver.Result.Ready
        assertEquals(current, result.config.baseUrl)
        assertTrue(result.changed)
        assertFalse("当前子网有可用候选时不应先广播", discovered)
        assertEquals(listOf(current), attempts)
        assertEquals(
            listOf(GatewayResolver.Stage.Connecting, GatewayResolver.Stage.Trying(current)),
            stages,
        )
    }

    @Test
    fun goesStraightToDiscoveryWhenAllSavedAddressesAreOutsideCurrentSubnet() = runBlocking {
        val current = "http://10.0.0.8:8765"
        val attempts = mutableListOf<String>()
        val stages = mutableListOf<GatewayResolver.Stage>()
        val result = GatewayResolver.resolve(
            saved = pairing(
                "http://192.168.2.37:8765",
                candidates = listOf("http://192.168.2.27:8765", "http://192.168.2.20:8765"),
            ),
            discover = { listOf(DiscoveredGateway("Lenovo", listOf(current))) },
            probe = { url, _ ->
                attempts.add(url)
                GatewayResolver.Probe.Ok("Lenovo")
            },
            acceptUrl = { it.contains("10.0.0.") },
            onStage = { stages.add(it) },
        )
        assertTrue(result is GatewayResolver.Result.Ready)
        result as GatewayResolver.Result.Ready
        assertEquals(current, result.config.baseUrl)
        assertTrue(result.changed)
        assertTrue(result.discoveryUsed)
        assertEquals("旧网段保存地址不应再被探测", listOf(current), attempts)
        assertEquals(
            listOf(
                GatewayResolver.Stage.Connecting,
                GatewayResolver.Stage.Discovering,
                GatewayResolver.Stage.Trying(current),
            ),
            stages,
        )
        // 当前子网的发现地址优先保留，旧的跨网段候选仍保留给以后回到那个网络时使用
        assertEquals("http://192.168.2.37:8765", result.config.candidateUrls.first())
    }

    @Test
    fun doesNotProbeDiscoveredAddressesOutsideCurrentSubnet() = runBlocking {
        val attempts = mutableListOf<String>()
        val result = GatewayResolver.resolve(
            saved = pairing("http://192.168.2.37:8765"),
            discover = {
                listOf(
                    DiscoveredGateway(
                        "Lenovo",
                        listOf("http://192.168.2.50:8765", "http://192.168.0.140:8765"),
                    ),
                )
            },
            probe = { url, _ ->
                attempts.add(url)
                GatewayResolver.Probe.Ok("Lenovo")
            },
            acceptUrl = { it.contains("192.168.0.") },
        )
        assertTrue(result is GatewayResolver.Result.Ready)
        result as GatewayResolver.Result.Ready
        assertEquals("http://192.168.0.140:8765", result.config.baseUrl)
        assertEquals(listOf("http://192.168.0.140:8765"), attempts)
    }
}
