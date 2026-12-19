package com.myprogram.dsh_remote.data

/**
 * SSE 长连接客户端的时间与退避策略（纯 JVM，便于单元测试）。
 *
 * 与网关契约（docs/PROTOCOL.md §3.1）对齐：
 * - 网关每 15s 推 `ping`；
 * - 客户端 40s 收不到任何事件即视为断线并重连；
 * - 断线指数退避 1s→2s→4s→8s（上限），加少量随机抖动避免多端同时重连。
 *
 * 读超时（45s）略大于空闲判定（40s）：正常情况下由看门狗在 40s 主动断开半开连接；
 * 若读协程因系统调度迟迟没跑，socket 读超时 45s 仍能兜底抛错触发重连。
 */
object SsePolicy {

    /** 超过这么久没收到任何 SSE 行（含 ping/注释/空行）即视为半开/假死。 */
    const val IDLE_TIMEOUT_MS = 40_000L

    /** Socket 读超时：比 [IDLE_TIMEOUT_MS] 略大，作为看门狗失效时的兜底。 */
    const val READ_TIMEOUT_MS = 45_000L

    /** 看门狗轮询间隔。 */
    const val WATCHDOG_TICK_MS = 2_000L

    /** 两次看门狗 tick 间隔超过此值，说明进程/设备被挂起过，本轮跳过误判。 */
    const val WATCHDOG_SUSPEND_GAP_MS = 8_000L

    const val INITIAL_DELAY_MS = 1_000L
    const val MAX_DELAY_MS = 8_000L
    const val MAX_JITTER_MS = 250L

    /** 连接维持这么久才把「连续失败」清零；连上即断仍继续退避。 */
    const val STABLE_CONNECTION_MS = 10_000L

    /**
     * 连续失败 [failures] 次后，下一次重连前应等待的毫秒数（含抖动）。
     * failures ≤ 1 → 1s；之后 2s、4s、8s 封顶。
     */
    fun delayForFailures(failures: Int, jitterMs: Long = 0L): Long {
        val exponent = (failures - 1).coerceIn(0, 10)
        val base = (INITIAL_DELAY_MS shl exponent).coerceAtMost(MAX_DELAY_MS)
        return base + jitterMs.coerceIn(0L, MAX_JITTER_MS)
    }

    /** 连接是否足够稳定（稳定后断线才能把退避重置回 1s）。 */
    fun isStableConnection(connectedDurationMs: Long): Boolean =
        connectedDurationMs >= STABLE_CONNECTION_MS

    /** 是否已超过空闲上限（40s 无任何 SSE 行）。 */
    fun isIdle(nowElapsedMs: Long, lastActivityElapsedMs: Long): Boolean =
        nowElapsedMs - lastActivityElapsedMs > IDLE_TIMEOUT_MS
}
