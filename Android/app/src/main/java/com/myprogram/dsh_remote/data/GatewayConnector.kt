package com.myprogram.dsh_remote.data

import kotlinx.coroutines.delay

/** 一次连接尝试的进度（用于配对页展示「正在连接…（第 1/2 次）」）。 */
data class ConnectProgress(
    val attempt: Int,
    val maxAttempts: Int,
    val address: String,
    val candidateIndex: Int,
    val candidateCount: Int,
)

/**
 * 所有候选地址都失败后的错误，携带尝试过的地址与服务端诊断提示。
 */
class ConnectFailure(
    val kind: GatewayException.Kind,
    val attemptedAddresses: List<String>,
    val hints: List<String> = emptyList(),
    cause: Throwable? = null,
) : Exception(cause?.message ?: kind.name, cause)

/**
 * 局域网多地址连接器：
 * 按「首选 + 其余候选」顺序逐个尝试，每个地址最多 [MAX_ATTEMPTS] 次（间隔 1s），
 * 单次尝试的时间预算 15s。首个成功地址作为 baseUrl，其余写入 candidateUrls。
 */
object GatewayConnector {

    /** 单次尝试的时间预算（15s / 次）。 */
    const val ATTEMPT_TIMEOUT_MS = 15_000L
    const val MAX_ATTEMPTS = 2
    const val RETRY_DELAY_MS = 1_000L

    /** 最多尝试的候选地址数，避免地址列表异常时长时间卡住。 */
    const val MAX_CANDIDATES = 4

    private const val HEALTH_CONNECT_TIMEOUT_MS = 7_000
    private const val HEALTH_READ_TIMEOUT_MS = 8_000
    private const val FOLLOW_UP_CONNECT_TIMEOUT_MS = 3_000
    private const val FOLLOW_UP_READ_TIMEOUT_MS = 6_000
    private const val MIN_REMAINING_MS = 600

    /** 每次尝试的临时状态：服务端 /health 下发的诊断提示。 */
    private class AttemptState {
        var hints: List<String> = emptyList()
    }

    /**
     * 只探测 + 校验令牌（不登记设备、不保存），用于「测试连接」。
     */
    suspend fun test(
        candidates: List<String>,
        token: String,
        deviceId: String,
        deviceName: String,
        onProgress: (ConnectProgress) -> Unit = {},
    ): PairingConfig = connectInternal(
        candidates = candidates,
        token = token,
        deviceId = deviceId,
        deviceName = deviceName,
        registerDevice = false,
        onProgress = onProgress,
    )

    /**
     * 探测 + 校验令牌 + 登记设备，返回以「首个成功地址」为首选的 PairingConfig。
     */
    suspend fun connect(
        candidates: List<String>,
        token: String,
        deviceId: String,
        deviceName: String,
        onProgress: (ConnectProgress) -> Unit = {},
    ): PairingConfig = connectInternal(
        candidates = candidates,
        token = token,
        deviceId = deviceId,
        deviceName = deviceName,
        registerDevice = true,
        onProgress = onProgress,
    )

    private suspend fun connectInternal(
        candidates: List<String>,
        token: String,
        deviceId: String,
        deviceName: String,
        registerDevice: Boolean,
        onProgress: (ConnectProgress) -> Unit,
    ): PairingConfig {
        val trimmedToken = token.trim()
        if (trimmedToken.isEmpty()) throw IllegalArgumentException("empty token")
        val addresses = PairingParser
            .normalizeCandidates(candidates.firstOrNull(), candidates.drop(1))
            .take(MAX_CANDIDATES)
        if (addresses.isEmpty()) throw IllegalArgumentException("empty address")

        var lastError: Throwable? = null
        var lastHints: List<String> = emptyList()
        for ((index, address) in addresses.withIndex()) {
            for (attempt in 1..MAX_ATTEMPTS) {
                val state = AttemptState()
                try {
                    return probeOnce(
                        address = address,
                        token = trimmedToken,
                        deviceId = deviceId,
                        deviceName = deviceName,
                        registerDevice = registerDevice,
                        attempt = attempt,
                        candidateIndex = index,
                        candidateCount = addresses.size,
                        allAddresses = addresses,
                        state = state,
                        onProgress = onProgress,
                    )
                } catch (e: GatewayException) {
                    lastError = e
                    if (state.hints.isNotEmpty()) lastHints = state.hints
                    // 令牌错误/协议不兼容：换地址也没用，直接失败（保留已尝试信息）。
                    if (e.kind == GatewayException.Kind.Unauthorized ||
                        e.kind == GatewayException.Kind.ProtocolMismatch
                    ) {
                        throw ConnectFailure(
                            kind = e.kind,
                            attemptedAddresses = addresses,
                            hints = lastHints,
                            cause = e,
                        )
                    }
                } catch (e: Exception) {
                    lastError = e
                    if (state.hints.isNotEmpty()) lastHints = state.hints
                }
                if (attempt < MAX_ATTEMPTS) delay(RETRY_DELAY_MS)
            }
        }
        throw ConnectFailure(
            kind = (lastError as? GatewayException)?.kind ?: GatewayException.Kind.Unreachable,
            attemptedAddresses = addresses,
            hints = lastHints,
            cause = lastError,
        )
    }

    private suspend fun probeOnce(
        address: String,
        token: String,
        deviceId: String,
        deviceName: String,
        registerDevice: Boolean,
        attempt: Int,
        candidateIndex: Int,
        candidateCount: Int,
        allAddresses: List<String>,
        state: AttemptState,
        onProgress: (ConnectProgress) -> Unit,
    ): PairingConfig {
        onProgress(
            ConnectProgress(
                attempt = attempt,
                maxAttempts = MAX_ATTEMPTS,
                address = address,
                candidateIndex = candidateIndex,
                candidateCount = candidateCount,
            ),
        )
        val startedAt = System.currentTimeMillis()
        fun remaining(): Int =
            (ATTEMPT_TIMEOUT_MS - (System.currentTimeMillis() - startedAt)).toInt().coerceAtLeast(0)

        val health = GatewayApi.health(
            baseUrl = address,
            connectTimeoutMs = minOf(HEALTH_CONNECT_TIMEOUT_MS, remaining().coerceAtLeast(1_000)),
            readTimeoutMs = minOf(HEALTH_READ_TIMEOUT_MS, remaining().coerceAtLeast(1_000)),
        )
        state.hints = health.hints
        if (health.protocol != GatewayApi.PROTOCOL_VERSION) {
            throw GatewayException(
                GatewayException.Kind.ProtocolMismatch,
                message = "protocol ${health.protocol}",
            )
        }
        if (remaining() <= MIN_REMAINING_MS) {
            throw GatewayException(GatewayException.Kind.Unreachable, message = "health timeout")
        }
        val candidate = PairingConfig(
            baseUrl = address,
            token = token,
            deviceId = deviceId,
            deviceName = deviceName,
            candidateUrls = allAddresses.filterNot { it == address },
        )
        val server = GatewayApi.server(
            config = candidate,
            connectTimeoutMs = minOf(FOLLOW_UP_CONNECT_TIMEOUT_MS, remaining()),
            readTimeoutMs = minOf(FOLLOW_UP_READ_TIMEOUT_MS, remaining().coerceAtLeast(1_000)),
        )
        if (server.protocol != GatewayApi.PROTOCOL_VERSION) {
            throw GatewayException(
                GatewayException.Kind.ProtocolMismatch,
                message = "protocol ${server.protocol}",
            )
        }
        val result = candidate.copy(
            hostName = server.hostName.ifBlank { health.hostName }.ifBlank { null },
        )
        if (registerDevice) {
            GatewayApi.registerDevice(
                result,
                connectTimeoutMs = FOLLOW_UP_CONNECT_TIMEOUT_MS,
                readTimeoutMs = FOLLOW_UP_READ_TIMEOUT_MS,
            )
        }
        return result
    }
}
