package com.myprogram.dsh_remote.ui.web

/**
 * 连接失败后的自动重试退避（纯 JVM，便于单元测试）。
 *
 * 与前台 UI 的倒计时一致：第一次失败 4s 后重试，之后 8s，上限 15s；
 * 上限不宜太长：电脑 Wi-Fi 恢复/重新上线时手机网络未必触发变化，只能靠这轮重试发现；
 * 旧版本上限 30s，用户体感就是「手机又连不上了」。
 * 网络恢复（networkEpoch）、回到前台或用户手动点重试时会立即重新开始（failures 清零）。
 */
object GateRetryPolicy {

    const val BASE_DELAY_MS = 4_000L
    const val MAX_DELAY_MS = 15_000L

    /** 第 [failures] 次失败（从 1 开始；0 视作首次）之后等待的毫秒数。 */
    fun delayMs(failures: Int): Long {
        var delay = BASE_DELAY_MS
        repeat((failures - 1).coerceIn(0, 8)) {
            delay = (delay * 2).coerceAtMost(MAX_DELAY_MS)
        }
        return delay
    }

    /** 失败页倒计时展示用（向上取整到秒）。 */
    fun seconds(failures: Int): Int = ((delayMs(failures) + 999L) / 1000L).toInt()
}
