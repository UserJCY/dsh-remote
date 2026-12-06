package com.myprogram.dsh_remote.data

import kotlinx.coroutines.coroutineScope

/**
 * 解析「现在能用的」电脑网关地址。
 *
 * 配对时保存的地址会随电脑的 DHCP 租约、路由器网段、Wi-Fi 频段变化而失效。
 * 以前 App 只会去连保存的旧地址：旧地址连不上时 WebView 只剩一片黑屏，没有任何提示。
 * 这里改成两步：
 *  1. 先依次探测已保存的地址（baseUrl + 候选地址）；
 *  2. 都失败时用 UDP 局域网发现找到电脑的当前地址，再验证令牌。
 * 探测过程中通过 [onStage] 上报阶段，供原生连接页展示。
 */
object GatewayResolver {

    /** 单次地址探测的结果。 */
    sealed interface Probe {
        /** 地址可用且令牌有效；[hostName] 是电脑名（可能为空）。 */
        data class Ok(val hostName: String?) : Probe

        /** 该地址不可用；[kind] 说明原因。 */
        data class Failed(val kind: FailureKind) : Probe
    }

    /** 连接失败类型（决定连接页文案）。 */
    enum class FailureKind { Unreachable, NotFound, Unauthorized, ProtocolMismatch }

    /** 探测阶段（连接页文案）。 */
    sealed interface Stage {
        /** 正在连接保存的地址。 */
        data object Connecting : Stage

        /** 保存的地址都不可用，正在局域网里重新发现电脑。 */
        data object Discovering : Stage

        /** 正在尝试某个候选地址。 */
        data class Trying(val address: String) : Stage
    }

    /** 解析结果。 */
    sealed interface Result {
        /**
         * 找到可用网关。
         * @param config 可用的配对配置（[PairingConfig.baseUrl] 已修正）
         * @param changed 地址是否与保存的不同（需要写回 DataStore）
         * @param discoveryUsed 是否借助局域网发现才连上
         */
        data class Ready(
            val config: PairingConfig,
            val changed: Boolean,
            val discoveryUsed: Boolean,
        ) : Result

        /**
         * 所有地址都不可用。
         * @param kind 失败类型
         * @param triedUrls 已尝试的地址（诊断日志 / 详情用）
         * @param discoveredHosts 局域网里发现的电脑名（可为空）
         */
        data class Failed(
            val kind: FailureKind,
            val triedUrls: List<String> = emptyList(),
            val discoveredHosts: List<String> = emptyList(),
        ) : Result
    }

    /** 单次探测的连接/读取超时（局域网内正常在毫秒级）。 */
    private const val PROBE_CONNECT_TIMEOUT_MS = 1_500
    private const val PROBE_READ_TIMEOUT_MS = 2_000

    /** 最多尝试几个保存的地址 / 发现出来的地址。 */
    private const val MAX_SAVED_PROBES = 3
    private const val MAX_DISCOVERED_PROBES = 3

    /** 写回时最多保留几个候选地址。 */
    private const val MAX_SAVED_CANDIDATES = 4

    /** 地址的展示形式：去掉协议与尾部斜杠。 */
    fun addressLabel(url: String): String =
        url.removePrefix("http://").removePrefix("https://").trimEnd('/')

    /**
     * 解析可用网关。
     *
     * @param saved 已保存的配对信息（地址可能已失效）
     * @param discover 局域网发现（UDP）；默认什么都不做，方便单测注入
     * @param probe 地址探测；默认走真实 HTTP（/api/v1/health + /api/v1/server）
     * @param onStage 阶段回调（在调用方线程执行；跨线程调用请自行切线程）
     * @returns 可用的配对配置或失败原因
     */
    suspend fun resolve(
        saved: PairingConfig,
        discover: suspend () -> List<DiscoveredGateway> = { emptyList() },
        probe: (url: String, token: String) -> Probe = ::probeHttp,
        onStage: (Stage) -> Unit = {},
    ): Result = coroutineScope {
        val tried = linkedSetOf<String>()
        var unauthorized = false
        var protocolMismatch = false
        var discoveredUrls: List<String> = emptyList()
        var discoveredHosts: List<String> = emptyList()
        var discoveryUsed = false
        var workingUrl: String? = null
        var workingHost: String? = null

        /** 探测一个地址；返回 true 表示它可用。 */
        suspend fun tryProbe(url: String, announce: Boolean): Boolean {
            if (url.isBlank() || !tried.add(url)) return false
            if (announce) onStage(Stage.Trying(url))
            when (val outcome = probe(url, saved.token)) {
                is Probe.Ok -> {
                    workingUrl = url
                    workingHost = outcome.hostName
                    return true
                }

                is Probe.Failed -> when (outcome.kind) {
                    FailureKind.Unauthorized -> unauthorized = true
                    FailureKind.ProtocolMismatch -> protocolMismatch = true
                    FailureKind.Unreachable, FailureKind.NotFound -> Unit
                }
            }
            return false
        }

        onStage(Stage.Connecting)
        // 保存的地址可能包含旧 DHCP 地址 / 另一频段的地址，按顺序试，能连上就不必广播。
        val savedUrls = saved.orderedUrls().take(MAX_SAVED_PROBES)
        for ((index, url) in savedUrls.withIndex()) {
            // 第一个地址沿用「正在连接电脑…」，后续地址显示具体地址。
            if (tryProbe(url, announce = index > 0)) break
        }

        if (workingUrl == null) {
            onStage(Stage.Discovering)
            val found = try {
                discover()
            } catch (_: Exception) {
                emptyList()
            }
            discoveryUsed = found.isNotEmpty()
            discoveredHosts = found.mapNotNull { gateway ->
                gateway.hostName.ifBlank { gateway.urls.firstOrNull() ?: "" }.ifBlank { null }
            }.distinct()
            discoveredUrls = found.flatMap { it.urls }.distinct()
            var attempts = 0
            for (url in discoveredUrls) {
                if (attempts >= MAX_DISCOVERED_PROBES) break
                if (tried.contains(url)) continue
                attempts++
                if (tryProbe(url, announce = true)) break
            }
        }

        val usableUrl = workingUrl
        if (usableUrl != null) {
            val candidates = buildList {
                for (url in saved.orderedUrls()) if (url != usableUrl) add(url)
                for (url in discoveredUrls) if (url != usableUrl) add(url)
            }.filter { it.isNotBlank() }.distinct().take(MAX_SAVED_CANDIDATES)
            return@coroutineScope Result.Ready(
                config = saved.copy(
                    baseUrl = usableUrl,
                    hostName = workingHost ?: saved.hostName,
                    candidateUrls = candidates,
                    lastUsedAt = System.currentTimeMillis(),
                ),
                changed = usableUrl != saved.baseUrl,
                discoveryUsed = discoveryUsed,
            )
        }

        val kind = when {
            unauthorized -> FailureKind.Unauthorized
            protocolMismatch -> FailureKind.ProtocolMismatch
            discoveredHosts.isNotEmpty() -> FailureKind.Unreachable
            else -> FailureKind.NotFound
        }
        Result.Failed(
            kind = kind,
            triedUrls = tried.toList(),
            discoveredHosts = discoveredHosts,
        )
    }

    /** 真实 HTTP 探测：health 判断地址可达，server 校验令牌（401 → 配对失效）。 */
    private fun probeHttp(url: String, token: String): Probe {
        return try {
            val health = GatewayApi.health(
                baseUrl = url,
                connectTimeoutMs = PROBE_CONNECT_TIMEOUT_MS,
                readTimeoutMs = PROBE_READ_TIMEOUT_MS,
            )
            if (health.protocol != GatewayApi.PROTOCOL_VERSION) {
                return Probe.Failed(FailureKind.ProtocolMismatch)
            }
            val candidate = PairingConfig(
                baseUrl = url,
                token = token,
                deviceId = "",
                deviceName = "",
            )
            val server = GatewayApi.server(
                config = candidate,
                connectTimeoutMs = PROBE_CONNECT_TIMEOUT_MS,
                readTimeoutMs = PROBE_READ_TIMEOUT_MS,
            )
            if (server.protocol != GatewayApi.PROTOCOL_VERSION) {
                Probe.Failed(FailureKind.ProtocolMismatch)
            } else {
                Probe.Ok(server.hostName.ifBlank { health.hostName }.ifBlank { null })
            }
        } catch (e: GatewayException) {
            Probe.Failed(
                when (e.kind) {
                    GatewayException.Kind.Unauthorized -> FailureKind.Unauthorized
                    GatewayException.Kind.ProtocolMismatch -> FailureKind.ProtocolMismatch
                    else -> FailureKind.Unreachable
                },
            )
        } catch (_: Exception) {
            Probe.Failed(FailureKind.Unreachable)
        }
    }
}
