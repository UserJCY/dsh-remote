package com.myprogram.dsh_remote.service

import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.myprogram.dsh_remote.AppForeground
import com.myprogram.dsh_remote.DshRemoteApp
import com.myprogram.dsh_remote.NativeEventBus
import com.myprogram.dsh_remote.R
import com.myprogram.dsh_remote.data.GatewayApi
import com.myprogram.dsh_remote.data.GatewayException
import com.myprogram.dsh_remote.data.GatewayResolver
import com.myprogram.dsh_remote.data.LanDiscovery
import com.myprogram.dsh_remote.data.LanSweep
import com.myprogram.dsh_remote.data.NetAddress
import com.myprogram.dsh_remote.data.PairingConfig
import com.myprogram.dsh_remote.data.PairingStore
import com.myprogram.dsh_remote.data.SsePolicy
import com.myprogram.dsh_remote.notification.Notifications
import com.myprogram.dsh_remote.notification.TurnNoticePolicy
import java.net.HttpURLConnection
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.coroutineContext
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject

/**
 * 常驻前台服务：独立 SSE 长连接监听 turn / approval / question，
 * 交给系统通知；点击通知打开对应会话（docs/ANDROID-BRIDGE.md §3.4）。
 *
 * 断联自愈（v1.5）：
 * - 40s 无任何 SSE 行（网关每 15s ping）时由看门狗主动断开重连；socket 读超时 45s 兜底；
 * - 断线重连指数退避 1s→2s→4s→8s（+抖动）；只有连接稳定 ≥10s 才重置退避；
 * - 系统网络变化（available/lost/link-properties）立刻打断等待/旧连接并重连；
 * - 连续失败且在后台时，用 1.4 的 GatewayResolver/LanDiscovery 重新发现电脑新地址并写回；
 * - 配对失效(401) 停止并提示；新配对/地址变更由 ACTION_RECONNECT 立即生效。
 */
private const val TAG = "NotificationWatchService"

/** 服务注册网络回调后的静默窗口：忽略注册瞬间的基线回调。 */
private const val NETWORK_CALLBACK_SETTLE_MS = 1_500L

/** 连续失败多少次后，后台尝试重新发现网关地址。 */
private const val REDISCOVER_FAILURE_THRESHOLD = 3

/** 两次后台重新发现的最小间隔（避免离线/丢包时频繁 UDP 广播耗电）。 */
private const val REDISCOVER_MIN_INTERVAL_MS = 20_000L

private const val REDISCOVER_UDP_TIMEOUT_MS = 2_200L
private const val REDISCOVER_UDP_GRACE_MS = 600L

/**
 * turn ended 之后等待 SSE 快照（宿主 500ms 节流）的时间；
 * 到点仍没有新的 lastPreview 快照时，用 GET /sessions 补拉一次。
 */
private const val TURN_PREVIEW_SETTLE_MS = 600L

class NotificationWatchService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var watchJob: Job? = null

    @Volatile
    private var currentConnection: HttpURLConnection? = null

    @Volatile
    private var hostName: String? = null

    private var currentConfig: PairingConfig? = null

    @Volatile
    private var watchedSessionIds: Set<String> = emptySet()

    private var watchRequestJob: Job? = null

    /** 每次「要求重连」（网络变化/配置更新/服务端 resync）自增；旧连接据此立刻放弃。 */
    @Volatile
    private var reconnectGeneration = 0L

    /** 本次唤醒是否需要把连续失败计数清零（网络恢复/配置变化需要；普通断开不需要）。 */
    @Volatile
    private var resetBackoffPending = false

    private val wakeSignal = Channel<Unit>(Channel.CONFLATED)

    /** 最近一次收到任何 SSE 行（含 ping/注释/空行）的时刻（elapsedRealtime）。 */
    @Volatile
    private var lastSseActivityAt = 0L

    @Volatile
    private var consecutiveFailures = 0

    @Volatile
    private var lastRediscoverAttemptAt = 0L

    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var networkCallbackRegisteredAt = 0L
    private var lastNetworkSignature: String? = null

    @Volatile
    private var networkCallbackPrimed = false

    private lateinit var store: PairingStore
    private val sessionTitles = ConcurrentHashMap<String, String>()

    /** 每个会话最近一条 assistant 回复预览（来自 sessions 快照的 lastPreview，按 lastRole 过滤）。 */
    private val sessionPreviews = ConcurrentHashMap<String, String>()

    /** 每个会话最近一次「带 lastPreview 的快照」修订号，用于判断 turn 结束后预览是否已刷新。 */
    private val previewRevisions = ConcurrentHashMap<String, Long>()
    private val previewRevisionCounter = AtomicLong(0)

    /** 等待预览刷新后发通知的 turn 任务（同会话新 turn 会替换旧任务）。 */
    private val turnNotifyJobs = ConcurrentHashMap<String, Job>()
    private val approvalSessions = ConcurrentHashMap<String, String>()
    private val questionSessions = ConcurrentHashMap<String, String>()

    override fun onCreate() {
        super.onCreate()
        store = PairingStore(applicationContext)
        isRunning = true
        registerNetworkCallback()
        Log.i(TAG, "service created")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Log.i(TAG, "onStartCommand action=${intent?.action ?: ACTION_START}")
        when (intent?.action) {
            ACTION_STOP -> {
                // 用户从通知栏关闭：记住开关状态后停止
                DshRemoteApp.appScope.launch {
                    runCatching { PairingStore(applicationContext).setNotificationsEnabled(false) }
                }
                stopEverything()
                return Service.START_NOT_STICKY
            }

            ACTION_RECONNECT -> {
                // 配对地址/令牌变了：新配对应当解除 401 封锁，并立刻用最新快照重连
                clearAuthRejected()
                startForegroundCompat()
                ensureWatchLoop()
                requestReconnect("config updated", resetBackoff = true)
            }

            else -> {
                // ACTION_START（或系统 START_STICKY 重建时的 null）：显式启动视为新开始
                if (intent?.action == ACTION_START) clearAuthRejected()
                startForegroundCompat()
                ensureWatchLoop()
            }
        }
        return Service.START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        isRunning = false
        Log.i(TAG, "service destroyed")
        unregisterNetworkCallback()
        turnNotifyJobs.values.forEach { runCatching { it.cancel() } }
        turnNotifyJobs.clear()
        watchJob?.cancel()
        watchJob = null
        watchRequestJob?.cancel()
        watchRequestJob = null
        runCatching { currentConnection?.disconnect() }
        currentConnection = null
        scope.cancel()
        super.onDestroy()
    }

    // ---- 网络变化回调（Wi-Fi 切换 / 恢复联网 / IP 变化立即重连） ----

    private fun registerNetworkCallback() {
        runCatching {
            val manager = getSystemService(ConnectivityManager::class.java) ?: return
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    lastNetworkSignature = runCatching {
                        LanDiscovery.ipv4Signature(manager.getLinkProperties(network))
                    }.getOrDefault("")
                    onNetworkSignal("available")
                }

                override fun onLost(network: Network) {
                    lastNetworkSignature = null
                    onNetworkSignal("lost")
                }

                override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                    // DHCP 续租 / IPv6 RA 也会回调：IPv4 地址没变时不需要断开健康的 SSE。
                    val signature = LanDiscovery.ipv4Signature(linkProperties)
                    if (networkCallbackPrimed && signature == lastNetworkSignature) return
                    lastNetworkSignature = signature
                    onNetworkSignal("link-properties")
                }

                override fun onUnavailable() {
                    networkCallbackPrimed = true
                }
            }
            manager.registerDefaultNetworkCallback(callback)
            connectivityManager = manager
            networkCallback = callback
            networkCallbackRegisteredAt = SystemClock.elapsedRealtime()
            Log.i(TAG, "network callback registered")
        }.onFailure {
            Log.w(TAG, "network callback unavailable: ${it.javaClass.simpleName}: ${it.message}")
        }
    }

    private fun unregisterNetworkCallback() {
        val manager = connectivityManager
        val callback = networkCallback
        if (manager != null && callback != null) {
            runCatching { manager.unregisterNetworkCallback(callback) }
        }
        connectivityManager = null
        networkCallback = null
    }

    private fun onNetworkSignal(reason: String) {
        if (!networkCallbackPrimed) {
            networkCallbackPrimed = true
            return
        }
        val now = SystemClock.elapsedRealtime()
        if (now - networkCallbackRegisteredAt < NETWORK_CALLBACK_SETTLE_MS) return
        Log.i(TAG, "network $reason -> reconnect")
        requestReconnect("network $reason", resetBackoff = true)
    }

    /**
     * 请求尽快重连：打断当前阻塞读与退避等待，并让进行中的连接尝试作废。
     * 可从任意线程调用（网络回调 / onStartCommand）。
     */
    private fun requestReconnect(reason: String, resetBackoff: Boolean = true) {
        Log.i(TAG, "reconnect requested: $reason")
        reconnectGeneration += 1
        if (resetBackoff) resetBackoffPending = true
        wakeSignal.trySend(Unit)
        runCatching { currentConnection?.disconnect() }
    }

    // ---- 前台通知 ----

    private fun startForegroundCompat() {
        val notification = Notifications.connectionNotification(this, hostName)
        val type = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            else -> 0
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(Notifications.ID_CONNECTION, notification, type)
            } else {
                startForeground(Notifications.ID_CONNECTION, notification)
            }
            Log.i(TAG, "foreground started type=$type host=${hostName ?: "-"}")
        } catch (e: Exception) {
            // 极端情况下（权限被撤销/系统限制）不要崩溃
            Log.w(TAG, "startForeground failed: ${e.javaClass.simpleName}: ${e.message}")
            stopSelf()
        }
    }

    private fun updateConnectionNotification() {
        Notifications.post(
            this,
            Notifications.ID_CONNECTION,
            Notifications.connectionNotification(this, hostName),
        )
    }

    // ---- SSE 循环 ----

    private fun ensureWatchLoop() {
        if (watchJob?.isActive == true) return
        watchJob = scope.launch { watchLoop() }
    }

    private suspend fun watchLoop() {
        Log.i(TAG, "watch loop started")
        while (scope.isActive) {
            val snapshot = store.snapshot()
            val config = snapshot.active
            if (config == null || !snapshot.notificationsEnabled) {
                Log.i(TAG, "watch loop stop: paired=${config != null} enabled=${snapshot.notificationsEnabled}")
                stopEverything()
                return
            }
            hostName = config.hostName ?: config.displayAddress
            updateConnectionNotification()
            val genAtStart = reconnectGeneration
            // 丢弃进入本次连接前积压的唤醒：本次快照已经是最新配置/网络状态。
            wakeSignal.tryReceive()
            Log.i(
                TAG,
                "sse connecting ${config.baseUrl} failures=$consecutiveFailures",
            )
            val startedAt = SystemClock.elapsedRealtime()
            var established = false
            try {
                established = connectAndRead(config, genAtStart)
            } catch (e: CancellationException) {
                throw e
            } catch (e: GatewayException) {
                if (e.kind == GatewayException.Kind.Unauthorized) {
                    Log.w(TAG, "sse unauthorized: ${e.message}")
                    onUnauthorized(config.token)
                    stopEverything()
                    return
                }
                Log.w(TAG, "sse http error kind=${e.kind} code=${e.httpCode} message=${e.message}")
            } catch (e: Exception) {
                // 网络异常：按指数退避重连
                Log.w(TAG, "sse error: ${e.javaClass.simpleName}: ${e.message}")
            }
            if (!scope.isActive) break
            val lastedMs = SystemClock.elapsedRealtime() - startedAt
            val stable = established && SsePolicy.isStableConnection(lastedMs)
            if (stable) {
                consecutiveFailures = 0
            } else {
                consecutiveFailures += 1
            }
            val wakeRequested = wakeSignal.tryReceive().isSuccess
            val resetRequested = resetBackoffPending.also { resetBackoffPending = false }
            val superseded = reconnectGeneration != genAtStart
            if (wakeRequested || resetRequested || superseded) {
                // 网络恢复 / 配置更新 / 服务端 resync：立刻用最新快照重连
                consecutiveFailures = 0
                Log.i(
                    TAG,
                    "immediate reconnect wake=${wakeRequested || resetRequested} superseded=$superseded",
                )
                continue
            }
            // 连续失败且在后台：尝试用局域网发现找回换 IP 后的电脑地址
            if (consecutiveFailures >= REDISCOVER_FAILURE_THRESHOLD && !AppForeground.isForeground) {
                if (tryRediscoverInBackground(config)) {
                    consecutiveFailures = 0
                    continue
                }
            }
            val delayMs = SsePolicy.delayForFailures(consecutiveFailures, jitterMs())
            if (stable) {
                Log.i(TAG, "sse closed after ${lastedMs}ms, retry in ${delayMs}ms")
            } else {
                Log.i(
                    TAG,
                    "sse disconnected after ${lastedMs}ms (established=$established), " +
                        "retry in ${delayMs}ms (failures=$consecutiveFailures)",
                )
            }
            val woken = withTimeoutOrNull(delayMs) { wakeSignal.receive() } != null
            if (woken || reconnectGeneration != genAtStart) {
                resetBackoffPending = false
                consecutiveFailures = 0
                Log.i(TAG, "reconnect wake -> immediate retry")
            }
        }
        Log.i(TAG, "watch loop exited")
    }

    private fun jitterMs(): Long =
        if (SsePolicy.MAX_JITTER_MS <= 0L) 0L else Random.nextLong(0L, SsePolicy.MAX_JITTER_MS + 1L)

    /**
     * 建立一条 SSE 并读到断开；返回是否成功建连并开始读流。
     * 看门狗在 40s 无任何行时主动断开（半开/假死），读到 null（服务端正常关闭）或异常时返回/抛出。
     */
    private fun connectAndRead(config: PairingConfig, genAtStart: Long): Boolean {
        val conn = GatewayApi.openEventStream(config)
        currentConnection = conn
        if (reconnectGeneration != genAtStart) {
            if (currentConnection === conn) currentConnection = null
            conn.disconnect()
            return false
        }
        currentConfig = config
        watchedSessionIds = emptySet()
        sessionPreviews.clear()
        previewRevisions.clear()
        watchRequestJob?.cancel()
        lastSseActivityAt = SystemClock.elapsedRealtime()
        Log.i(TAG, "sse connected ${config.baseUrl}")
        val watchdog = scope.launch {
            var lastTick = SystemClock.elapsedRealtime()
            while (isActive) {
                delay(SsePolicy.WATCHDOG_TICK_MS)
                val now = SystemClock.elapsedRealtime()
                if (now - lastTick > SsePolicy.WATCHDOG_SUSPEND_GAP_MS) {
                    // 设备休眠/协程被系统挂起后恢复：先给读协程机会消费内核缓冲区里的心跳，
                    // 避免把「进程刚被唤醒」误判成连接空闲。
                    lastTick = now
                    continue
                }
                lastTick = now
                if (reconnectGeneration != genAtStart) break
                if (SsePolicy.isIdle(now, lastSseActivityAt)) {
                    Log.w(
                        TAG,
                        "sse idle ${now - lastSseActivityAt}ms > ${SsePolicy.IDLE_TIMEOUT_MS}ms, reconnecting",
                    )
                    runCatching { conn.disconnect() }
                    break
                }
            }
        }
        try {
            conn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                var eventName: String? = null
                val data = StringBuilder()
                while (scope.isActive) {
                    val line = reader.readLine() ?: break
                    lastSseActivityAt = SystemClock.elapsedRealtime()
                    when {
                        line.isEmpty() -> {
                            val name = eventName
                            if (!name.isNullOrBlank() && data.isNotEmpty()) {
                                dispatch(name, data.toString())
                            }
                            eventName = null
                            data.setLength(0)
                        }

                        line.startsWith(":") -> Unit // SSE 注释/心跳

                        line.startsWith("event:") -> eventName = line.removePrefix("event:").trim()

                        line.startsWith("data:") -> {
                            if (data.isNotEmpty()) data.append('\n')
                            data.append(line.removePrefix("data:").trimStart())
                        }
                    }
                }
            }
        } finally {
            watchdog.cancel()
            if (currentConnection === conn) currentConnection = null
            conn.disconnect()
        }
        return true
    }

    private fun dispatch(event: String, dataJson: String) {
        // 通知服务只关心这几类事件；item/transcript 可能很大，先过滤再解析。
        when (event) {
            "ping", "item", "transcript" -> return
        }
        val json = runCatching { JSONObject(dataJson) }.getOrNull() ?: return
        when (event) {
            "hello" -> {
                json.optJSONObject("server")?.optString("hostName")?.takeIf { it.isNotBlank() }?.let {
                    hostName = it
                    updateConnectionNotification()
                }
            }

            "resync" -> {
                Log.i(TAG, "server requested resync reason=${json.optString("reason")}")
                requestReconnect("server resync", resetBackoff = true)
            }

            "sessions" -> {
                val sessions = json.optJSONArray("sessions")
                rememberSessions(sessions)
                // 协议里 turn 属于会话级事件，部分实现只推给 watched 连接；
                // 通知服务在拿到列表快照后订阅全部会话，保证回合结束通知不漏。
                maybeUpdateWatch(collectSessionIds(sessions))
            }

            "session" -> rememberSession(json.optJSONObject("session"))

            "turn" -> {
                // 用户要求：每次 agent 回复完成都要提醒（包含 App 在前台时）。
                if (json.optString("state") == "ended") {
                    val sessionId = json.optString("sessionId")
                    if (sessionId.isNotBlank()) {
                        val reason = json.optString("reason", "complete")
                        Log.i(TAG, "turn ended session=$sessionId reason=$reason")
                        scheduleTurnNotification(sessionId, reason)
                    }
                }
            }

            "approval" -> {
                val approval = json.optJSONObject("approval") ?: return
                val sessionId = approval.optString("sessionId")
                val approvalId = approval.optString("id")
                if (sessionId.isNotBlank()) {
                    Log.i(TAG, "approval session=$sessionId id=$approvalId")
                    if (approvalId.isNotBlank()) approvalSessions[approvalId] = sessionId
                    notifyApproval(
                        sessionId = sessionId,
                        approvalTitle = approval.optString("title"),
                        description = approval.optString("description"),
                    )
                }
            }

            "question" -> {
                val question = json.optJSONObject("question") ?: return
                val sessionId = question.optString("sessionId")
                val questionId = question.optString("id")
                if (sessionId.isNotBlank()) {
                    Log.i(TAG, "question session=$sessionId id=$questionId")
                    if (questionId.isNotBlank()) questionSessions[questionId] = sessionId
                    val first = question.optJSONArray("questions")?.optJSONObject(0)
                    notifyQuestion(sessionId, first?.optString("question").orEmpty())
                }
            }

            "approval.resolved" -> {
                val id = json.optString("id")
                approvalSessions.remove(id)?.let { sessionId ->
                    runCatching {
                        NotificationManagerCompat.from(this)
                            .cancel(sessionId, Notifications.ID_APPROVAL)
                    }
                }
            }

            "question.resolved" -> {
                val id = json.optString("id")
                questionSessions.remove(id)?.let { sessionId ->
                    runCatching {
                        NotificationManagerCompat.from(this)
                            .cancel(sessionId, Notifications.ID_QUESTION)
                    }
                }
            }

            "notice" -> NativeEventBus.emit("notice", json)
        }
    }

    private fun rememberSessions(sessions: JSONArray?) {
        if (sessions == null) return
        for (i in 0 until sessions.length()) {
            rememberSession(sessions.optJSONObject(i))
        }
    }

    private fun collectSessionIds(sessions: JSONArray?): List<String> {
        if (sessions == null) return emptyList()
        return buildList {
            for (i in 0 until sessions.length()) {
                val session = sessions.optJSONObject(i) ?: continue
                val id = session.optString("id")
                // 只订阅可能产生 turn 的会话：进行中/等审批/等回答；避免为静止会话拉整段 transcript
                val status = session.optString("status")
                if (id.isNotBlank() && (status == "running" || status == "waiting_approval" || status == "waiting_question")) {
                    add(id)
                }
            }
        }
    }

    /** 会话集合变化时向网关 POST /watch；节流由「集合是否变化」保证。 */
    private fun maybeUpdateWatch(activeSessionIds: List<String>) {
        val config = currentConfig ?: return
        val active = activeSessionIds.toSet()
        // 保留仍在 watch 里的会话（回合刚结束的会话可能还有尾随 turn 事件）
        val target = (watchedSessionIds + active).take(60).toSet()
        if (target.isEmpty() || target == watchedSessionIds) return
        if (watchRequestJob?.isActive == true) return
        watchedSessionIds = target
        watchRequestJob = scope.launch {
            try {
                GatewayApi.watch(config, target.toList())
                Log.i(TAG, "watch ${target.size} sessions")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "watch failed: ${e.javaClass.simpleName}: ${e.message}")
                watchedSessionIds = emptySet()
            }
        }
    }

    /**
     * 记录会话标题与回复预览。
     *
     * 注意：
     * - `sessions` 快照里的 summary 才带 `lastPreview`/`lastRole`；
     * - `session` 详情帧（宿主 flushSession）不含 `lastPreview`，只更新标题，不能清空/覆盖预览；
     * - 只有 assistant 的预览才会成为「回复内容」，用户自己的消息（lastRole=user）会被忽略。
     */
    private fun rememberSession(session: JSONObject?) {
        if (session == null) return
        val id = session.optString("id")
        if (id.isBlank()) return
        val title = session.optString("title").trim()
        if (title.isNotEmpty()) sessionTitles[id] = title
        if (session.has("lastPreview")) {
            val normalized = TurnNoticePolicy.normalizePreview(
                role = session.optString("lastRole"),
                preview = session.optString("lastPreview"),
            )
            if (normalized != null) {
                sessionPreviews[id] = normalized
            } else {
                sessionPreviews.remove(id)
            }
            previewRevisions[id] = previewRevisionCounter.incrementAndGet()
        }
    }

    private fun sessionTitle(sessionId: String): String? =
        sessionTitles[sessionId]?.takeIf { it.isNotBlank() }

    private fun sessionPreview(sessionId: String): String? =
        sessionPreviews[sessionId]?.takeIf { it.isNotBlank() }

    /**
     * turn 结束 → 延迟一小会等最新的 sessions 快照（宿主 500ms 节流），
     * 若仍没有新预览则用 GET /sessions 补拉，再发通知。
     * 同一会话的旧任务会被取消（连续快速回合以最后一次为准）。
     */
    private fun scheduleTurnNotification(sessionId: String, reason: String) {
        val baselineRevision = previewRevisions[sessionId] ?: 0L
        turnNotifyJobs.remove(sessionId)?.cancel()
        val job = scope.launch {
            try {
                delay(TURN_PREVIEW_SETTLE_MS)
                if (!isActive) return@launch
                var preview = sessionPreview(sessionId)
                if ((previewRevisions[sessionId] ?: 0L) == baselineRevision) {
                    // turn 结束事件先于带新预览的 sessions 快照到达：补拉一次权威列表
                    val config = currentConfig
                    if (config != null) {
                        val fetched = runCatching { GatewayApi.sessions(config) }.getOrNull()
                        if (fetched != null) {
                            rememberSessions(fetched.optJSONArray("sessions"))
                            preview = sessionPreview(sessionId)
                        } else {
                            Log.w(TAG, "turn preview fallback fetch failed session=$sessionId")
                        }
                    }
                }
                Log.i(
                    TAG,
                    "notify turn session=$sessionId reason=$reason preview=${preview?.length ?: 0}chars",
                )
                notifyTurn(sessionId, reason, preview)
            } finally {
                val self = coroutineContext[Job]
                if (self != null) turnNotifyJobs.remove(sessionId, self)
            }
        }
        turnNotifyJobs[sessionId] = job
    }

    /**
     * 后台自愈：SSE 连续多次连不上时，按 1.4 的连接门策略先用保存地址/候选探测，
     * 再 UDP 发现并用（当前 + 最近配对令牌）核对身份；找到新地址就写回 DataStore，
     * 下一轮 watchLoop 自动读取新地址并重连。前台时由 WebScreen 连接门负责，避免重复发现。
     *
     * @returns 只有「地址/令牌变了并已写回」才返回 true（立即重连）；同地址仍失败则走正常退避。
     */
    private suspend fun tryRediscoverInBackground(fallback: PairingConfig): Boolean {
        val now = SystemClock.elapsedRealtime()
        if (now - lastRediscoverAttemptAt < REDISCOVER_MIN_INTERVAL_MS) return false
        lastRediscoverAttemptAt = now
        val current = runCatching { store.snapshot().active }.getOrNull() ?: fallback
        val recent = runCatching {
            store.recent().filter { it.token != current.token }.take(3)
        }.getOrDefault(emptyList())
        Log.i(TAG, "background rediscovery start base=${current.baseUrl}")
        val localSubnets = runCatching { LanDiscovery.localIpv4Subnets(applicationContext) }
            .getOrDefault(emptyList())
        val acceptUrl: (String) -> Boolean = { url -> NetAddress.isInAnySubnet(url, localSubnets) }
        val result = runCatching {
            GatewayResolver.resolve(
                saved = current,
                knownPairings = recent,
                discover = {
                    LanSweep.discoverGateways(
                        applicationContext,
                        REDISCOVER_UDP_TIMEOUT_MS,
                        REDISCOVER_UDP_GRACE_MS,
                    )
                },
                acceptUrl = acceptUrl,
            )
        }.getOrNull()
        return when (result) {
            is GatewayResolver.Result.Ready -> {
                if (result.changed) {
                    runCatching { store.saveActive(result.config) }
                    Log.i(
                        TAG,
                        "background rediscovered base=${result.config.baseUrl} " +
                            "host=${result.config.hostName ?: "-"} discovery=${result.discoveryUsed}",
                    )
                    true
                } else {
                    Log.i(TAG, "background rediscovery: saved address reachable again base=${result.config.baseUrl}")
                    false
                }
            }

            is GatewayResolver.Result.Failed -> {
                Log.w(
                    TAG,
                    "background rediscovery failed kind=${result.kind} " +
                        "tried=${result.triedUrls.joinToString(",")}",
                )
                false
            }

            null -> {
                Log.w(TAG, "background rediscovery error")
                false
            }
        }
    }

    // ---- 通知 ----

    private fun notifyTurn(sessionId: String, reason: String, preview: String?) {
        Notifications.post(
            this,
            sessionId,
            Notifications.ID_TURN,
            Notifications.turnNotification(
                this,
                sessionId,
                sessionTitle(sessionId),
                reason,
                preview,
            ),
        )
    }

    private fun notifyApproval(sessionId: String, approvalTitle: String?, description: String?) {
        Notifications.post(
            this,
            sessionId,
            Notifications.ID_APPROVAL,
            Notifications.approvalNotification(
                this,
                sessionId,
                sessionTitle(sessionId),
                approvalTitle,
                description,
            ),
        )
    }

    private fun notifyQuestion(sessionId: String, question: String?) {
        Notifications.post(
            this,
            sessionId,
            Notifications.ID_QUESTION,
            Notifications.questionNotification(this, sessionId, sessionTitle(sessionId), question),
        )
    }

    private fun onUnauthorized(token: String) {
        // 记录失效令牌（只存哈希），避免回到前台/系统重建后对同一个失效令牌反复自动重试、重复弹「配对已失效」。
        authRejectedTokenHash = token.hashCode()
        Log.w(TAG, "pairing unauthorized, stop watching and notify")
        Notifications.post(
            this,
            Notifications.ID_PAIRING_LOST,
            Notifications.pairingLostNotification(this),
        )
        NativeEventBus.emit(
            "notice",
            JSONObject()
                .put("level", "error")
                .put("code", "unauthorized")
                .put("text", getString(R.string.notif_pairing_lost_text)),
        )
    }

    private fun stopEverything() {
        Log.i(TAG, "stopEverything")
        turnNotifyJobs.values.forEach { runCatching { it.cancel() } }
        turnNotifyJobs.clear()
        watchJob?.cancel()
        watchJob = null
        watchRequestJob?.cancel()
        watchRequestJob = null
        currentConfig = null
        watchedSessionIds = emptySet()
        runCatching { currentConnection?.disconnect() }
        currentConnection = null
        runCatching {
            stopForeground(Service.STOP_FOREGROUND_REMOVE)
            val manager = getSystemService(NotificationManager::class.java)
            manager?.cancel(Notifications.ID_CONNECTION)
        }
        stopSelf()
    }

    companion object {
        const val ACTION_START = "com.myprogram.dsh_remote.action.START_NOTIFICATION_WATCH"
        const val ACTION_STOP = "com.myprogram.dsh_remote.action.STOP_NOTIFICATION_WATCH"
        const val ACTION_RECONNECT = "com.myprogram.dsh_remote.action.RECONNECT_NOTIFICATION_WATCH"

        @Volatile
        var isRunning: Boolean = false
            private set

        /** 最近一次 401 的令牌哈希；相同令牌不自动重启（等待重新配对/显式开启）。 */
        @Volatile
        private var authRejectedTokenHash: Int? = null

        fun isAuthRejected(token: String): Boolean = authRejectedTokenHash == token.hashCode()

        fun clearAuthRejected() {
            authRejectedTokenHash = null
        }

        fun start(context: Context) {
            val intent = Intent(context, NotificationWatchService::class.java).setAction(ACTION_START)
            ContextCompat.startForegroundService(context, intent)
        }

        /**
         * 新增或切换配对地址/令牌后调用：服务未运行则启动，已运行则立刻断开旧 SSE 用新配置重连。
         * 相比 stop()+start() 不依赖 onDestroy/onCreate 的竞态。
         */
        fun reconnect(context: Context) {
            val intent = Intent(context, NotificationWatchService::class.java).setAction(ACTION_RECONNECT)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            runCatching { context.stopService(Intent(context, NotificationWatchService::class.java)) }
        }
    }
}
