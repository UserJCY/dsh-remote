package com.myprogram.dsh_remote

import com.myprogram.dsh_remote.data.SsePolicy
import com.myprogram.dsh_remote.notification.TurnNoticePolicy
import com.myprogram.dsh_remote.ui.web.GateRetryPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 断联自愈相关的纯 JVM 策略测试：SSE 退避/空闲判定、连接门重试退避、回复预览选择。 */
class ReconnectPolicyTest {

    // ---- SSE 重连退避 ----

    @Test
    fun sseBackoffGrowsExponentiallyAndCapsAtEightSeconds() {
        assertEquals(1_000L, SsePolicy.delayForFailures(0))
        assertEquals(1_000L, SsePolicy.delayForFailures(1))
        assertEquals(2_000L, SsePolicy.delayForFailures(2))
        assertEquals(4_000L, SsePolicy.delayForFailures(3))
        assertEquals(8_000L, SsePolicy.delayForFailures(4))
        assertEquals(8_000L, SsePolicy.delayForFailures(5))
        assertEquals(8_000L, SsePolicy.delayForFailures(99))
    }

    @Test
    fun sseBackoffJitterIsBoundedAndAdditive() {
        assertEquals(1_250L, SsePolicy.delayForFailures(1, 250L))
        assertEquals(8_000L, SsePolicy.delayForFailures(9, 0L))
        assertEquals(8_250L, SsePolicy.delayForFailures(9, 250L))
        // 抖动上限 250ms：超出的部分被夹紧
        assertEquals(8_250L, SsePolicy.delayForFailures(9, 9_999L))
        assertEquals(1_000L, SsePolicy.delayForFailures(1, -50L))
    }

    @Test
    fun sseConnectionMustLastBeforeBackoffResets() {
        assertFalse(SsePolicy.isStableConnection(0L))
        assertFalse(SsePolicy.isStableConnection(9_999L))
        assertTrue(SsePolicy.isStableConnection(10_000L))
        assertTrue(SsePolicy.isStableConnection(60_000L))
    }

    @Test
    fun sseIdleWatchdogUsesFortySeconds() {
        // 网关每 15s 心跳：30s 没数据还不算断（容忍两次心跳抖动）
        assertFalse(SsePolicy.isIdle(nowElapsedMs = 30_000L, lastActivityElapsedMs = 0L))
        assertFalse(SsePolicy.isIdle(nowElapsedMs = 40_000L, lastActivityElapsedMs = 0L))
        assertTrue(SsePolicy.isIdle(nowElapsedMs = 40_001L, lastActivityElapsedMs = 0L))
        // 心跳 15s 更新一次活动时间则永不误判
        assertFalse(SsePolicy.isIdle(nowElapsedMs = 55_000L, lastActivityElapsedMs = 40_000L))
        // socket 读超时必须比空闲判定略大，保证看门狗先动手
        assertTrue(SsePolicy.READ_TIMEOUT_MS > SsePolicy.IDLE_TIMEOUT_MS)
        assertTrue(SsePolicy.WATCHDOG_TICK_MS < SsePolicy.IDLE_TIMEOUT_MS)
        assertTrue(SsePolicy.WATCHDOG_SUSPEND_GAP_MS > SsePolicy.WATCHDOG_TICK_MS)
    }

    // ---- 连接门自动重试退避 ----

    @Test
    fun gateRetryBacksOffFromFourToFifteenSeconds() {
        assertEquals(4_000L, GateRetryPolicy.delayMs(0))
        assertEquals(4_000L, GateRetryPolicy.delayMs(1))
        assertEquals(8_000L, GateRetryPolicy.delayMs(2))
        assertEquals(15_000L, GateRetryPolicy.delayMs(3))
        assertEquals(15_000L, GateRetryPolicy.delayMs(4))
        assertEquals(15_000L, GateRetryPolicy.delayMs(20))
        assertEquals(4, GateRetryPolicy.seconds(1))
        assertEquals(8, GateRetryPolicy.seconds(2))
        assertEquals(15, GateRetryPolicy.seconds(99))
    }

    // ---- 回复完成通知预览 ----

    @Test
    fun onlyAssistantPreviewIsUsedAsReplyContent() {
        assertEquals("已完成全部检查。", TurnNoticePolicy.normalizePreview("assistant", " 已完成全部检查。 "))
        assertNull(TurnNoticePolicy.normalizePreview("user", "帮我看看为什么断联"))
        assertNull(TurnNoticePolicy.normalizePreview("tool", "{}"))
        assertNull(TurnNoticePolicy.normalizePreview("assistant", "   "))
        // 旧网关没有 lastRole 字段时保持兼容
        assertEquals("预览文本", TurnNoticePolicy.normalizePreview(null, "预览文本"))
        assertEquals("预览文本", TurnNoticePolicy.normalizePreview("", "预览文本"))
        // 角色大小写/空白容错
        assertEquals("ok", TurnNoticePolicy.normalizePreview(" Assistant ", "ok"))
    }

    @Test
    fun shortPreviewIsTruncatedAt120Chars() {
        val long = "甲".repeat(130)
        val short = TurnNoticePolicy.shortText(long, "回复已完成")
        assertEquals(121, short.length) // 120 字 + 省略号
        assertEquals(long.take(120) + "…", short)
        assertEquals("短回复", TurnNoticePolicy.shortText("短回复", "回复已完成"))
        assertEquals("回复已完成", TurnNoticePolicy.shortText(null, "回复已完成"))
        assertEquals("回复已完成", TurnNoticePolicy.shortText("   ", "回复已完成"))
    }
}
