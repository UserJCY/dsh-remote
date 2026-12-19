package com.myprogram.dsh_remote.data

import kotlinx.coroutines.coroutineScope

/**
 * 解析「现在能用的」电脑网关地址。
 *
 * 配对时保存的地址会随电脑的 DHCP 租约、路由器网段、Wi-Fi 频段变化而失效。
 * 这里不依赖保存的 IP，而是把「配对过的电脑」当作身份：
 *  1. 先快速探测已保存地址（baseUrl + 候选地址），能连上就不广播；
 *  2. 连不上就发 UDP 局域网发现，用配对令牌在发现的电脑里核对身份
 *     （先试当前配对，再试最近配对过的其它电脑），找到就写回新地址。
 * 手机 App 启动、电脑换 IP、Wi-Fi 切换后都能靠这一步自动恢复。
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

        /** 保存的地址都不可用，正在局域网里搜索配对过的电脑。 */
        data object Discovering : Stage

        /** 正在尝试某个候选地址。 */
        data class Trying(val address: String) : Stage
    }

    /** 解析结果。 */
    sealed interface Result {
        /**
         * 找到可用网关。
         * @param config 可用的配对配置（地址/令牌/电脑名已修正）
         * @param changed 地址或配对的电脑是否与当前不同（需要写回 DataStore）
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
         * @param triedUrls 已尝试的地址（诊断日志用）
         * @param discoveredHosts 局域网里发现但没连上的电脑名（可为空）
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

    /** 最多尝试几个保存的地址。 */
    private const val MAX_SAVED_PROBES = 3

    /** 单次解析最多发几个探测请求（地址 × 令牌），避免网络异常时长时间卡住。 */
    private const val MAX_TOTAL_PROBES = 8

    /** 最多用几份配对（当前 + 最近配对）的令牌去核对发现的电脑。 */
    private const val MAX_TOKENS = 3

    /** 写回时最多保留几个候选地址。 */
    private const val MAX_SAVED_CANDIDATES = 4

    /** 地址的展示形式：去掉协议与尾部斜杠。 */
    fun addressLabel(url: String): String =
        url.removePrefix("http://").removePrefix("https://").trimEnd('/')

    /**
     * 解析可用网关。
     *
     * @param saved 当前保存的配对（地址可能已失效）
     * @param knownPairings 其它「配对过的电脑」（最近配对列表）；用它们的令牌核对发现的电脑
     * @param discover 局域网发现（UDP）；默认什么都不做，方便单测注入
     * @param probe 地址探测；默认走真实 HTTP（/api/v1/health + /api/v1/server）
     * @param acceptUrl 该地址是否值得探测（通常是「是否在手机当前 IPv4 子网内」）。
     *   不在当前子网的保存地址（例如手机热点时期电脑的旧 IP）直接跳过：
     *   既不会让重连提示停在旧 IP 上，也能立刻进入 UDP 重新发现。默认全部接受。
     * @param onStage 阶段回调（在调用方线程执行；跨线程调用请自行切线程）
     * @returns 可用的配对配置或失败原因
     */
    suspend fun resolve(
        saved: PairingConfig,
        knownPairings: List<PairingConfig> = emptyList(),
        discover: suspend () -> List<DiscoveredGateway> = { emptyList() },
        probe: (url: String, token: String) -> Probe = ::probeHttp,
        acceptUrl: (String) -> Boolean = { true },
        onStage: (Stage) -> Unit = {},
    ): Result = coroutineScope {
        val probed = linkedSetOf<String>() // "url|token"，同一组合只试一次
        val triedUrls = linkedSetOf<String>()
        var attempts = 0
        var unauthorized = false
        var protocolMismatch = false
        var discoveredUrls: List<String> = emptyList()
        var discoveredHosts: List<String> = emptyList()
        var discoveryUsed = false
        var workingUrl: String? = null
        var workingHost: String? = null
        var matched: PairingConfig? = null

        /** 用指定配对去探测一个地址；返回 true 表示它可用。 */
        suspend fun tryProbe(url: String, pairing: PairingConfig, announce: Boolean): Boolean {
            if (url.isBlank() || !acceptUrl(url)) return false
            val key = "$url|${pairing.token}"
            if (!probed.add(key)) return false
            if (attempts >= MAX_TOTAL_PROBES) return false
            attempts++
            if (triedUrls.add(url) && announce) onStage(Stage.Trying(url))
            when (val outcome = probe(url, pairing.token)) {
                is Probe.Ok -> {
                    workingUrl = url
                    workingHost = outcome.hostName
                    matched = pairing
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
        // 保存的地址可能包含旧 DHCP 地址 / 另一网络（手机热点等）的地址；只试当前子网的，
        // 能连上就不必广播。
        val savedUrls = saved.orderedUrls().take(MAX_SAVED_PROBES)
        for ((index, url) in savedUrls.withIndex()) {
            // 第一个地址沿用「正在连接电脑…」，后续地址显示具体地址。
            if (tryProbe(url, saved, announce = index > 0)) break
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
            // 第一轮：用当前配对的令牌核对所有发现的地址（只有一台电脑时一步就中）。
            for (url in discoveredUrls) {
                if (tryProbe(url, saved, announce = true)) break
            }
            // 第二轮：换用最近配对过的其它电脑的令牌（家里/公司多台电脑都配对过的情况）。
            if (workingUrl == null) {
                for (pairing in tokenPairings(saved, knownPairings).drop(1)) {
                    for (url in discoveredUrls) {
                        if (tryProbe(url, pairing, announce = false)) break
                    }
                    if (workingUrl != null) break
                }
            }
        }

        val usableUrl = workingUrl
        val base = matched
        if (usableUrl != null && base != null) {
            val candidates = buildList {
                for (pairing in listOf(saved) + knownPairings) {
                    for (url in pairing.orderedUrls()) if (url != usableUrl) add(url)
                }
                for (url in discoveredUrls) if (url != usableUrl) add(url)
            }.filter { it.isNotBlank() }.distinct()
            // 当前子网的候选优先保留（旧的跨网段 IP 仍留作以后回到那个网络时使用）。
            val prioritized = candidates.filter(acceptUrl) + candidates.filterNot(acceptUrl)
            return@coroutineScope Result.Ready(
                config = base.copy(
                    baseUrl = usableUrl,
                    hostName = workingHost ?: base.hostName,
                    candidateUrls = prioritized.take(MAX_SAVED_CANDIDATES),
                    lastUsedAt = System.currentTimeMillis(),
                ),
                changed = usableUrl != saved.baseUrl || base.token != saved.token,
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
            triedUrls = triedUrls.toList(),
            discoveredHosts = discoveredHosts,
        )
    }

    /**
     * 用来核对发现到的电脑的配对列表：当前配对在前，其余按「最近配对」顺序，同令牌去重。
     *
     * @param saved 当前配对
     * @param knownPairings 其它配对过的电脑
     * @returns 最多 [MAX_TOKENS] 份配对
     */
    fun tokenPairings(saved: PairingConfig, knownPairings: List<PairingConfig>): List<PairingConfig> = buildList {
        add(saved)
        for (pairing in knownPairings) {
            if (pairing.token.isBlank()) continue
            if (any { it.token == pairing.token }) continue
            add(pairing)
            if (size >= MAX_TOKENS) break
        }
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
