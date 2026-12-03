package com.myprogram.dsh_remote.service

import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.myprogram.dsh_remote.DshRemoteApp
import com.myprogram.dsh_remote.NativeEventBus
import com.myprogram.dsh_remote.R
import com.myprogram.dsh_remote.data.GatewayApi
import com.myprogram.dsh_remote.data.GatewayException
import com.myprogram.dsh_remote.data.PairingConfig
import com.myprogram.dsh_remote.data.PairingStore
import com.myprogram.dsh_remote.notification.Notifications
import java.io.IOException
import java.net.HttpURLConnection
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * 常驻前台服务：独立 SSE 长连接监听 turn / approval / question，
 * 交给系统通知；点击通知打开对应会话（docs/ANDROID-BRIDGE.md §3.4）。
 */
private const val TAG = "NotificationWatchService"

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

    private lateinit var store: PairingStore
    private val sessionTitles = ConcurrentHashMap<String, String>()
    /** 每个会话最近一条回复预览（来自 sessions/session 快照的 lastPreview）。 */
    private val sessionPreviews = ConcurrentHashMap<String, String>()
    private val approvalSessions = ConcurrentHashMap<String, String>()
    private val questionSessions = ConcurrentHashMap<String, String>()

    override fun onCreate() {
        super.onCreate()
        store = PairingStore(applicationContext)
        isRunning = true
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

            else -> {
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
        watchJob?.cancel()
        watchJob = null
        runCatching { currentConnection?.disconnect() }
        currentConnection = null
        scope.cancel()
        super.onDestroy()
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
        var backoff = 1_000L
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
            Log.i(TAG, "sse connecting ${config.baseUrl}")
            try {
                connectAndRead(config)
                backoff = 1_000L
                Log.i(TAG, "sse closed, retry in ${backoff}ms")
            } catch (e: CancellationException) {
                throw e
            } catch (e: GatewayException) {
                if (e.kind == GatewayException.Kind.Unauthorized) {
                    Log.w(TAG, "sse unauthorized: ${e.message}")
                    onUnauthorized()
                    stopEverything()
                    return
                }
                Log.w(TAG, "sse http error kind=${e.kind} code=${e.httpCode} message=${e.message}")
            } catch (e: Exception) {
                // 网络异常：按指数退避重连
                Log.w(TAG, "sse error: ${e.javaClass.simpleName}: ${e.message}, retry in ${backoff}ms")
            }
            if (!scope.isActive) break
            delay(backoff)
            backoff = (backoff * 2).coerceAtMost(8_000L)
        }
    }

    private fun connectAndRead(config: PairingConfig) {
        val conn = GatewayApi.openEventStream(config)
        currentConnection = conn
        currentConfig = config
        watchedSessionIds = emptySet()
        sessionPreviews.clear()
        watchRequestJob?.cancel()
        Log.i(TAG, "sse connected ${config.baseUrl}")
        try {
            conn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                var eventName: String? = null
                val data = StringBuilder()
                while (scope.isActive) {
                    val line = reader.readLine() ?: break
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
            currentConnection = null
            conn.disconnect()
        }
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
                        Log.i(
                            TAG,
                            "turn ended session=$sessionId reason=$reason " +
                                "preview=${sessionPreview(sessionId)?.length ?: 0}chars",
                        )
                        notifyTurn(sessionId, reason)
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

    private fun rememberSession(session: JSONObject?) {
        if (session == null) return
        val id = session.optString("id")
        if (id.isBlank()) return
        sessionTitles[id] = session.optString("title")
        session.optString("lastPreview").trim().takeIf { it.isNotBlank() }?.let { preview ->
            sessionPreviews[id] = preview
        }
    }

    private fun sessionTitle(sessionId: String): String? =
        sessionTitles[sessionId]?.takeIf { it.isNotBlank() }

    private fun sessionPreview(sessionId: String): String? =
        sessionPreviews[sessionId]?.takeIf { it.isNotBlank() }

    // ---- 通知 ----

    private fun notifyTurn(sessionId: String, reason: String) {
        Notifications.post(
            this,
            sessionId,
            Notifications.ID_TURN,
            Notifications.turnNotification(
                this,
                sessionId,
                sessionTitle(sessionId),
                reason,
                sessionPreview(sessionId),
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

    private fun onUnauthorized() {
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

        @Volatile
        var isRunning: Boolean = false
            private set

        fun start(context: Context) {
            val intent = Intent(context, NotificationWatchService::class.java).setAction(ACTION_START)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            runCatching { context.stopService(Intent(context, NotificationWatchService::class.java)) }
        }
    }
}
