package com.myprogram.dsh_remote

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.lifecycle.lifecycleScope
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.myprogram.dsh_remote.bridge.BridgeContract
import com.myprogram.dsh_remote.bridge.BridgeHost
import com.myprogram.dsh_remote.bridge.DshRemoteBridge
import com.myprogram.dsh_remote.data.ConnectProgress
import com.myprogram.dsh_remote.data.DownloadTooLargeException
import com.myprogram.dsh_remote.data.FileDownloader
import com.myprogram.dsh_remote.data.GatewayConnector
import com.myprogram.dsh_remote.data.GatewayException
import com.myprogram.dsh_remote.data.GatewayResolver
import com.myprogram.dsh_remote.data.LanDiscovery
import com.myprogram.dsh_remote.data.LanSweep
import com.myprogram.dsh_remote.data.NetAddress
import com.myprogram.dsh_remote.data.PairingConfig
import com.myprogram.dsh_remote.data.PairingParser
import com.myprogram.dsh_remote.data.PairingStore
import com.myprogram.dsh_remote.data.PdfPreviewRenderer
import com.myprogram.dsh_remote.data.PreviewPolicy
import com.myprogram.dsh_remote.data.UploadClient
import com.myprogram.dsh_remote.data.connectDiagnosticText
import com.myprogram.dsh_remote.notification.Notifications
import com.myprogram.dsh_remote.service.NotificationWatchService
import com.myprogram.dsh_remote.ui.pairing.PairingScreen
import com.myprogram.dsh_remote.ui.theme.DshremoteTheme
import com.myprogram.dsh_remote.ui.web.WebScreen
import com.myprogram.dsh_remote.util.MediaCapture
import com.myprogram.dsh_remote.util.PickFilesContract
import com.myprogram.dsh_remote.util.PickFilesInput
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** 顶层页面状态。 */
sealed interface Screen {
    data object Loading : Screen
    data object Pairing : Screen
    data class Web(val config: PairingConfig) : Screen
}

class MainActivity : ComponentActivity(), BridgeHost {

    companion object {
        private const val TAG = "DshRemote"
        const val EXTRA_SESSION_ID = "com.myprogram.dsh_remote.extra.SESSION_ID"
        const val EXTRA_SCREEN = "com.myprogram.dsh_remote.extra.SCREEN"
        const val ACTION_OPEN_PAIRING = "com.myprogram.dsh_remote.action.OPEN_PAIRING"
        const val SCREEN_PAIRING = "pairing"

        /** 局域网 UDP 发现等待时长（连接门重新发现电脑时用）。 */
        private const val DISCOVERY_TIMEOUT_MS = 2_200L

        /** 发现到第一台电脑后再多等一会，兼顾「连得快」和「收齐同网段的其它电脑」。 */
        private const val DISCOVERY_GRACE_MS = 600L

        /** 网络切换抖动去抖（trailing debounce：最后一次回调后静默这么久才触发一次）。 */
        private const val NETWORK_DEBOUNCE_MS = 1_500L
    }

    lateinit var store: PairingStore
        private set
    lateinit var bridge: DshRemoteBridge
        private set

    // ---- Compose 观察的状态 ----
    var screen: Screen by mutableStateOf(Screen.Loading)
        private set
    var config: PairingConfig? by mutableStateOf(null)
        private set
    var notificationsEnabled: Boolean by mutableStateOf(true)
        private set
    var watchRunning: Boolean by mutableStateOf(false)
        private set
    var pickSourceRequest: PickSourceRequest? by mutableStateOf(null)
        private set
    var pendingOpenSessionId: String? by mutableStateOf(null)
        private set

    /** 前台状态：Web 页的重连循环只在可见时运行，退到后台就暂停。 */
    var appResumed: Boolean by mutableStateOf(true)
        private set

    /** 网络变化计数：Wi-Fi 切换/重连后 Web 页据此立即重新确认电脑地址。 */
    var networkEpoch: Int by mutableStateOf(0)
        private set

    private val mainHandler = Handler(Looper.getMainLooper())
    private var networkCallbackPrimed = false
    private var lastNetworkSignature: String? = null
    private val networkChangeRunnable = Runnable {
        networkEpoch += 1
        Log.i(TAG, "network changed -> epoch=$networkEpoch")
    }
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            lastNetworkSignature = currentIpv4Signature(network)
            onNetworkEvent("available")
        }

        override fun onLost(network: Network) {
            lastNetworkSignature = null
            onNetworkEvent("lost")
        }

        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
            // DHCP 续租 / IPv6 RA / 路由变化都会回调，但 IPv4 地址没变时不是真正的换网；
            // 只有 IPv4 地址或前缀变了才让连接门重新解析（避免刚连上就无谓地闪一次重连提示）。
            val signature = LanDiscovery.ipv4Signature(linkProperties)
            if (networkCallbackPrimed && signature == lastNetworkSignature) {
                Log.i(TAG, "network event link-properties ignored (ipv4 unchanged: $signature)")
                return
            }
            lastNetworkSignature = signature
            onNetworkEvent("link-properties")
        }

        override fun onUnavailable() {
            onNetworkEvent("unavailable")
        }
    }

    private var deviceNameCache: String = ""
    private var deviceIdCache: String = ""
    private var notificationPermissionAsked = false
    private var notificationPermissionInFlight = false
    private var pendingWatchRequestId: String? = null
    private var pendingScanRequestId: String? = null
    private var pendingPick: PendingPick? = null
    private var pendingCameraOutput: Uri? = null
    private var pendingStorageDownload: PendingDownload? = null
    private var initialScreenIntent: String? = null

    // ---- Activity Result 启动器（构造期注册，必须在 STARTED 之前） ----

    private val scanLauncher = registerForActivityResult(ScanContract()) { result ->
        handleScanResult(result.contents)
    }

    private val bridgePickerLauncher = registerForActivityResult(PickFilesContract()) { uris ->
        handlePickedFiles(uris)
    }

    private val takePictureLauncher = registerForActivityResult(ActivityResultContracts.TakePicture()) { success ->
        handleCameraResult(success)
    }

    private val cameraPermissionLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        handleCameraPermission(granted)
    }

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            handleNotificationPermission(granted)
        }

    private val storagePermissionLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        handleStoragePermission(granted)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        store = PairingStore(applicationContext)
        bridge = DshRemoteBridge(applicationContext, this)
        registerNetworkCallback()

        intent?.getStringExtra(EXTRA_SESSION_ID)?.let { pendingOpenSessionId = it }
        intent?.getStringExtra(EXTRA_SCREEN)?.let { initialScreenIntent = it }
        if (intent?.action == ACTION_OPEN_PAIRING) initialScreenIntent = SCREEN_PAIRING

        setContent {
            DshremoteTheme {
                Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    AppContent()
                }
            }
        }

        lifecycleScope.launch {
            val active = store.active()
            deviceIdCache = store.deviceId()
            deviceNameCache = store.deviceName()
            notificationsEnabled = store.notificationsEnabled()
            config = active
            screen = when {
                initialScreenIntent == SCREEN_PAIRING -> Screen.Pairing
                active != null -> Screen.Web(active)
                else -> Screen.Pairing
            }
            initialScreenIntent = null
            Log.i(
                TAG,
                "startup paired=${active != null} base=${active?.baseUrl ?: "-"} " +
                    "notifications=$notificationsEnabled device=$deviceNameCache",
            )
            if (active != null && screen is Screen.Web) maybeStartWatch()
        }

        // 原生 notice 等非请求事件转发给 Web
        lifecycleScope.launch {
            NativeEventBus.events.collect { event ->
                bridge.emitEvent(event.type, event.payload)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.action == ACTION_OPEN_PAIRING) screen = Screen.Pairing
        intent.getStringExtra(EXTRA_SESSION_ID)?.let { pendingOpenSessionId = it }
        if (intent.getStringExtra(EXTRA_SCREEN) == SCREEN_PAIRING) screen = Screen.Pairing
    }

    override fun onResume() {
        super.onResume()
        appResumed = true
        watchRunning = NotificationWatchService.isRunning
        lifecycleScope.launch {
            notificationsEnabled = store.notificationsEnabled()
            // 被系统/厂商省电清理后回到 App：若通知服务本应运行，立即自愈重启
            // （401 配对失效由 NotificationWatchService.isAuthRejected 拦住，等待重新配对）
            if (config != null && notificationsEnabled && !NotificationWatchService.isRunning) {
                maybeStartWatch()
            }
        }
    }

    override fun onPause() {
        super.onPause()
        appResumed = false
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(networkChangeRunnable)
        runCatching {
            getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(networkCallback)
        }
        super.onDestroy()
    }

    /** 监听 Wi-Fi/移动网络切换：地址可能随网络一起变，让 Web 页立刻重新确认。 */
    private fun registerNetworkCallback() {
        runCatching {
            getSystemService(ConnectivityManager::class.java)?.registerDefaultNetworkCallback(networkCallback)
            Log.i(TAG, "network callback registered")
        }.onFailure {
            Log.w(TAG, "network callback unavailable: ${it.javaClass.simpleName}: ${it.message}")
        }
    }

    /** 当前网络的 IPv4 接口签名（地址/前缀列表）；用于区分真正的 IP 变化与 link-properties 抖动。 */
    private fun currentIpv4Signature(network: Network): String {
        val props = runCatching {
            getSystemService(ConnectivityManager::class.java)?.getLinkProperties(network)
        }.getOrNull()
        return LanDiscovery.ipv4Signature(props)
    }

    /**
     * 网络回调在 Connectivity 线程触发，统一切到主线程处理：
     * - 第一次回调只当作基线（离线启动时可能是 onUnavailable，之后 onAvailable 才算变化）；
     * - 之后的 available/lost/真实 IPv4 变化的 link-properties 用 trailing 去抖合并
     *   （Wi-Fi 切换会连发多个回调），静默 [NETWORK_DEBOUNCE_MS] 后只让 networkEpoch +1 一次。
     */
    private fun onNetworkEvent(reason: String) {
        if (!networkCallbackPrimed) {
            networkCallbackPrimed = true
            Log.i(TAG, "network callback baseline ($reason)")
            return
        }
        runOnUiThread {
            if (isDestroyed || isFinishing) return@runOnUiThread
            mainHandler.removeCallbacks(networkChangeRunnable)
            mainHandler.postDelayed(networkChangeRunnable, NETWORK_DEBOUNCE_MS)
            Log.i(TAG, "network event $reason (debounced)")
        }
    }

    // ---- Compose 内容 ----

    @Composable
    private fun AppContent() {
        when (val current = screen) {
            Screen.Loading -> LoadingScreen()

            Screen.Pairing -> PairingScreen(
                store = store,
                deviceName = deviceNameCache.ifBlank { store.defaultDeviceNameText() },
                hasActivePairing = config != null,
                onPair = { baseUrl, token, hostHint, candidates, onProgress ->
                    pairWith(baseUrl, token, hostHint, candidates, onProgress)
                },
                onTest = { baseUrl, token, candidates, onProgress ->
                    testConnection(baseUrl, token, candidates, onProgress)
                },
                diagnosticText = { error -> pairingFailureMessage(error) },
                onBack = if (config != null) ({ screen = Screen.Web(config!!) }) else null,
                onDisconnect = { disconnectPairing() },
            )

            is Screen.Web -> WebScreen(
                activity = this,
                config = current.config,
                pendingOpenSessionId = pendingOpenSessionId,
                onOpenSessionConsumed = { pendingOpenSessionId = null },
                onRepair = { screen = Screen.Pairing },
            )
        }

        pickSourceRequest?.let { request ->
            PickSourceDialog(
                request = request,
                onChoose = { source -> choosePickSource(source) },
                onDismiss = { cancelPickSource() },
            )
        }
    }

    @Composable
    private fun LoadingScreen() {
        Column(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            CircularProgressIndicator()
        }
    }

    @Composable
    private fun PickSourceDialog(
        request: PickSourceRequest,
        onChoose: (String) -> Unit,
        onDismiss: () -> Unit,
    ) {
        AlertDialog(
            onDismissRequest = onDismiss,
            title = { Text(stringResource(R.string.pick_source_title)) },
            text = {
                Column {
                    Text(
                        text = stringResource(R.string.pick_source_hint),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    Spacer(Modifier.height(12.dp))
                    TextButton(onClick = { onChoose(BridgeContract.Source.CAMERA) }) {
                        Text(stringResource(R.string.chooser_camera))
                    }
                    TextButton(onClick = { onChoose(BridgeContract.Source.GALLERY) }) {
                        Text(stringResource(R.string.chooser_gallery))
                    }
                    TextButton(onClick = { onChoose(BridgeContract.Source.FILES) }) {
                        Text(stringResource(R.string.chooser_file))
                    }
                }
            },
            confirmButton = {},
            dismissButton = {
                TextButton(onClick = onDismiss) { Text(stringResource(R.string.common_cancel)) }
            },
            modifier = Modifier.padding(8.dp),
        )
    }

    // ---- 配对 ----

    /**
     * 供 PairingScreen 调用：多地址探测 + 令牌校验 + 登记设备，成功后保存并切到 Web。
     *
     * @param candidates 备用地址（首选 [baseUrl] 在前，其余按顺序尝试）
     * @param onProgress 连接进度（IO 线程回调，内部已切主线程转发）
     */
    suspend fun pairWith(
        baseUrl: String,
        token: String,
        hostHint: String?,
        candidates: List<String>,
        onProgress: (ConnectProgress) -> Unit,
    ): Result<PairingConfig> {
        return try {
            val addresses = PairingParser.normalizeCandidates(baseUrl, candidates)
            val deviceId = store.deviceId()
            val deviceName = store.deviceName()
            val connected = withContext(Dispatchers.IO) {
                GatewayConnector.connect(
                    candidates = addresses,
                    token = token,
                    deviceId = deviceId,
                    deviceName = deviceName,
                    onProgress = { progress -> runOnUiThread { onProgress(progress) } },
                )
            }
            val cfg = connected.copy(hostName = connected.hostName ?: hostHint)
            applyPairing(cfg)
            Result.success(cfg)
        } catch (e: Exception) {
            Log.w(TAG, "pair failed: ${e.javaClass.simpleName}: ${e.message}")
            Result.failure(e)
        }
    }

    /** 「测试连接」：多地址探测 + 令牌校验，不登记设备、不保存。 */
    suspend fun testConnection(
        baseUrl: String,
        token: String,
        candidates: List<String>,
        onProgress: (ConnectProgress) -> Unit,
    ): Result<PairingConfig> {
        return try {
            val addresses = PairingParser.normalizeCandidates(baseUrl, candidates)
            val deviceId = store.deviceId()
            val deviceName = store.deviceName()
            val cfg = withContext(Dispatchers.IO) {
                GatewayConnector.test(
                    candidates = addresses,
                    token = token,
                    deviceId = deviceId,
                    deviceName = deviceName,
                    onProgress = { progress -> runOnUiThread { onProgress(progress) } },
                )
            }
            Result.success(cfg)
        } catch (e: Exception) {
            Log.w(TAG, "test connection failed: ${e.javaClass.simpleName}: ${e.message}")
            Result.failure(e)
        }
    }

    private suspend fun applyPairing(cfg: PairingConfig) {
        // 换令牌（重新扫码/令牌轮换）时旧 cookie 已失效：清掉让新 WebView 用新 token 重新种 cookie
        clearWebCookiesIfTokenChanged(config?.token, cfg.token)
        store.saveActive(cfg)
        deviceIdCache = cfg.deviceId
        deviceNameCache = cfg.deviceName
        config = cfg
        screen = Screen.Web(cfg)
        Log.i(TAG, "paired hostName=${cfg.hostName ?: "-"} base=${cfg.baseUrl} device=${cfg.deviceName}")
        reconnectWatchForGatewayChange()
    }

    // ---- 网关解析 / 断线重连 ----

    /**
     * 解析「现在能用的」网关地址（Web 页连接门调用）。
     *
     * 保存的地址可能因电脑 DHCP 变化而失效：先用保存地址探测，失败后 UDP 重新发现。
     * 找到新地址会写回 DataStore 并通知后台通知服务重连。
     *
     * @param saved 已保存的配对信息
     * @param onStage 连接阶段回调（已在主线程执行）
     * @returns 可用网关或失败原因
     */
    suspend fun resolveGateway(
        saved: PairingConfig,
        onStage: (GatewayResolver.Stage) -> Unit,
    ): GatewayResolver.Result {
        // 最近配对过的其它电脑：电脑换 IP / 换机时，用它们的令牌在发现的网关里核对身份。
        val recent = runCatching {
            store.recent().filter { it.token != saved.token }.take(3)
        }.getOrDefault(emptyList())
        val result = withContext(Dispatchers.IO) {
            // 只探测与手机当前处于同一 IPv4 子网的保存地址：手机热点时期电脑的旧 IP
            // （如 192.168.2.x）回到家里 Wi-Fi 后不可达，逐个探测会让重连卡在旧地址上。
            val localSubnets = runCatching { LanDiscovery.localIpv4Subnets(applicationContext) }
                .getOrDefault(emptyList())
            val acceptUrl: (String) -> Boolean = { url -> NetAddress.isInAnySubnet(url, localSubnets) }
            GatewayResolver.resolve(
                saved = saved,
                knownPairings = recent,
                discover = {
                    // UDP 广播不可用时（部分路由器/手机系统会丢弃）并行做同网段 TCP 健康检查兜底
                    LanSweep.discoverGateways(
                        applicationContext,
                        DISCOVERY_TIMEOUT_MS,
                        DISCOVERY_GRACE_MS,
                    )
                },
                acceptUrl = acceptUrl,
                onStage = { stage -> runOnUiThread { onStage(stage) } },
            )
        }
        when (result) {
            is GatewayResolver.Result.Ready -> Log.i(
                TAG,
                "gateway resolved base=${result.config.baseUrl} discovery=${result.discoveryUsed} changed=${result.changed}",
            )

            is GatewayResolver.Result.Failed -> Log.w(
                TAG,
                "gateway resolve failed kind=${result.kind} tried=${result.triedUrls.joinToString(",")} " +
                    "discovered=${result.discoveredHosts.joinToString(",")}",
            )
        }
        if (result is GatewayResolver.Result.Ready && result.changed) {
            adoptGateway(result.config)
        }
        return result
    }

    /** 采纳重新发现到的地址：写回存储、更新配对信息、让后台通知服务重连。 */
    private suspend fun adoptGateway(cfg: PairingConfig) {
        val previous = config
        clearWebCookiesIfTokenChanged(previous?.token, cfg.token)
        // 调用方（Web 页）可能因 config 变化在同一帧被取消重建：写盘用 NonCancellable 保证地址一定落盘。
        withContext(NonCancellable) { store.saveActive(cfg) }
        deviceIdCache = cfg.deviceId
        deviceNameCache = cfg.deviceName
        config = cfg
        screen = Screen.Web(cfg)
        Log.i(
            TAG,
            "gateway adopted base=${cfg.baseUrl} host=${cfg.hostName ?: "-"} " +
                "candidates=${cfg.candidateUrls.size} tokenChanged=${previous?.token != cfg.token}",
        )
        // 后台通知服务可能还挂在旧地址/旧令牌上：ACTION_RECONNECT 让它立刻改用新配置重新建连
        // （不再用 stop()+start()：二者异步竞态可能让 onDestroy 取消刚启动的新 watchLoop）。
        reconnectWatchForGatewayChange()
        val address = GatewayResolver.addressLabel(cfg.baseUrl)
        val message = if (previous != null && previous.token != cfg.token) {
            getString(R.string.gate_adopted_computer, cfg.hostName ?: address, address)
        } else {
            getString(R.string.gate_adopted, address)
        }
        Toast.makeText(this@MainActivity, message, Toast.LENGTH_SHORT).show()
    }

    /**
     * 令牌变化时清理 WebView 的 cookie：WebView 的 `buildLoadUrl` 只有在没有 cookie 时才会带
     * `?token=` 重新种 cookie；不清掉旧令牌留下的失效 cookie 会导致同地址重新配对后一直 401。
     */
    private fun clearWebCookiesIfTokenChanged(previousToken: String?, newToken: String) {
        if (previousToken != null && previousToken != newToken) {
            runCatching {
                CookieManager.getInstance().removeAllCookies(null)
                CookieManager.getInstance().flush()
            }
            Log.i(TAG, "webview cookies cleared after token change")
        }
    }

    fun disconnectPairing() {
        lifecycleScope.launch {
            NotificationWatchService.stop(this@MainActivity)
            watchRunning = false
            store.clearActive()
            config = null
            deviceIdCache = store.deviceId()
            deviceNameCache = store.deviceName()
            screen = Screen.Pairing
            Log.i(TAG, "pairing cleared")
        }
    }

    // ---- 通知 / 前台服务 ----

    fun requestNotificationsPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            maybeStartWatch()
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            maybeStartWatch()
            return
        }
        if (notificationPermissionAsked) return
        if (notificationPermissionInFlight) return
        notificationPermissionAsked = true
        notificationPermissionInFlight = true
        runCatching { notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) }
            .onFailure { notificationPermissionInFlight = false }
    }

    private fun maybeStartWatch() {
        val cfg = config ?: return
        if (!notificationsEnabled) return
        if (NotificationWatchService.isAuthRejected(cfg.token)) {
            // 该令牌已被网关 401 拒绝：不要自动重试/重复弹配对失效通知，等待重新配对或显式开启
            Log.i(TAG, "notification watch skipped: token rejected until re-pair")
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        try {
            NotificationWatchService.start(this)
            watchRunning = true
        } catch (_: Exception) {
            watchRunning = NotificationWatchService.isRunning
        }
    }

    /**
     * 配对地址/令牌更新后让通知服务用新配置重连：
     * 服务在跑 → 立刻断开旧 SSE；不在跑（被清理/首次开启）→ 顺便拉起。
     */
    private fun reconnectWatchForGatewayChange() {
        val cfg = config ?: return
        if (!notificationsEnabled) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        try {
            NotificationWatchService.clearAuthRejected()
            NotificationWatchService.reconnect(this)
            watchRunning = true
        } catch (e: Exception) {
            Log.w(TAG, "notification watch reconnect failed: ${e.javaClass.simpleName}: ${e.message}")
            watchRunning = NotificationWatchService.isRunning
        }
    }

    private fun handleNotificationPermission(granted: Boolean) {
        notificationPermissionInFlight = false
        val requestId = pendingWatchRequestId
        pendingWatchRequestId = null
        if (requestId != null) {
            if (granted) {
                startWatchInternal(requestId)
            } else {
                bridge.emitResult(
                    type = BridgeContract.Events.START_NOTIFICATION_WATCH,
                    requestId = requestId,
                    ok = false,
                    phase = BridgeContract.Phases.ERROR,
                    error = BridgeContract.Errors.PERMISSION_DENIED,
                    message = getString(R.string.perm_notifications_rationale),
                )
            }
        } else if (granted) {
            maybeStartWatch()
        }
    }

    private fun startWatchInternal(requestId: String) {
        lifecycleScope.launch {
            store.setNotificationsEnabled(true)
            notificationsEnabled = true
            try {
                NotificationWatchService.clearAuthRejected()
                NotificationWatchService.start(this@MainActivity)
                watchRunning = true
                Log.i(TAG, "notification watch start requested requestId=$requestId")
                bridge.emitResult(
                    type = BridgeContract.Events.START_NOTIFICATION_WATCH,
                    requestId = requestId,
                    ok = true,
                    phase = BridgeContract.Phases.DONE,
                    extra = JSONObject().put("running", true),
                )
            } catch (e: Exception) {
                watchRunning = NotificationWatchService.isRunning
                bridge.emitResult(
                    type = BridgeContract.Events.START_NOTIFICATION_WATCH,
                    requestId = requestId,
                    ok = false,
                    phase = BridgeContract.Phases.ERROR,
                    error = BridgeContract.Errors.PERMISSION_DENIED,
                    message = e.message,
                )
            }
        }
    }

    private fun stopWatchInternal(requestId: String) {
        lifecycleScope.launch {
            store.setNotificationsEnabled(false)
            notificationsEnabled = false
            NotificationWatchService.stop(this@MainActivity)
            watchRunning = false
            Log.i(TAG, "notification watch stopped requestId=$requestId")
            bridge.emitResult(
                type = BridgeContract.Events.STOP_NOTIFICATION_WATCH,
                requestId = requestId,
                ok = true,
                phase = BridgeContract.Phases.DONE,
                extra = JSONObject().put("running", false),
            )
        }
    }

    /** Web 页里的「后台通知」开关。 */
    fun setNotificationWatchFromUi(enabled: Boolean) {
        if (enabled) {
            onBridgeSetNotificationWatch(true, "native-ui")
        } else {
            onBridgeSetNotificationWatch(false, "native-ui")
        }
    }

    // ---- BridgeHost 实现 ----

    override fun environmentJson(): JSONObject {
        val dark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        return JSONObject().apply {
            put("app", "android")
            put("platform", "android")
            put("appVersion", BuildConfig.VERSION_NAME)
            put("sdkInt", Build.VERSION.SDK_INT)
            put("deviceName", config?.deviceName ?: deviceNameCache.ifBlank { PairingStore.defaultDeviceName() })
            put("deviceId", config?.deviceId ?: deviceIdCache)
            put("baseUrl", config?.baseUrl ?: "")
            put("paired", config != null)
            put("dark", dark)
            put("notifications", notificationsEnabled)
        }
    }

    override fun pairingJson(): JSONObject? {
        val current = config ?: return null
        return JSONObject().apply {
            put("baseUrl", current.baseUrl)
            put("token", current.token)
            put("deviceId", current.deviceId)
            put("deviceName", current.deviceName)
        }
    }

    override fun isWatchRunning(): Boolean = NotificationWatchService.isRunning

    override fun currentPairing(): PairingConfig? = config

    override fun onBridgeScanPairing(requestId: String) {
        pendingScanRequestId = requestId
        val options = ScanOptions().apply {
            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            setPrompt(getString(R.string.pair_scanning_hint))
            setBeepEnabled(false)
            setOrientationLocked(false)
            setBarcodeImageEnabled(false)
        }
        try {
            scanLauncher.launch(options)
        } catch (e: Exception) {
            pendingScanRequestId = null
            bridge.emitResult(
                type = BridgeContract.Events.SCAN_PAIRING,
                requestId = requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.CAMERA_UNAVAILABLE,
                message = e.message,
            )
        }
    }

    private fun handleScanResult(contents: String?) {
        val requestId = pendingScanRequestId
        pendingScanRequestId = null
        if (contents.isNullOrBlank()) {
            if (requestId != null) {
                bridge.emitResult(
                    type = BridgeContract.Events.SCAN_PAIRING,
                    requestId = requestId,
                    ok = false,
                    phase = BridgeContract.Phases.ERROR,
                    error = BridgeContract.Errors.CANCELLED,
                )
            }
            return
        }
        val payload = PairingParser.parsePairLink(contents)
        if (payload == null) {
            Log.w(TAG, "scan invalid pair code")
            if (requestId != null) {
                bridge.emitResult(
                    type = BridgeContract.Events.SCAN_PAIRING,
                    requestId = requestId,
                    ok = false,
                    phase = BridgeContract.Phases.ERROR,
                    error = BridgeContract.Errors.INVALID_CODE,
                    message = getString(R.string.pair_error_bad_link),
                )
            }
            return
        }
        lifecycleScope.launch {
            try {
                val deviceId = store.deviceId()
                val deviceName = store.deviceName()
                val connected = withContext(Dispatchers.IO) {
                    GatewayConnector.connect(
                        candidates = payload.candidateUrls,
                        token = payload.token,
                        deviceId = deviceId,
                        deviceName = deviceName,
                    )
                }
                val cfg = connected.copy(hostName = connected.hostName ?: payload.hostName)
                Log.i(
                    TAG,
                    "scan paired base=${cfg.baseUrl} host=${cfg.hostName ?: "-"} " +
                        "candidates=${cfg.candidateUrls.size}",
                )
                if (requestId != null) {
                    bridge.emitResult(
                        type = BridgeContract.Events.SCAN_PAIRING,
                        requestId = requestId,
                        ok = true,
                        phase = BridgeContract.Phases.DONE,
                        extra = JSONObject().apply {
                            put("payload", contents)
                            put("url", cfg.baseUrl)
                            put("token", cfg.token)
                            put("hostName", cfg.hostName ?: "")
                        },
                    )
                }
                applyPairing(cfg)
            } catch (e: Exception) {
                Log.w(TAG, "scan connect failed: ${e.message}")
                if (requestId != null) {
                    bridge.emitResult(
                        type = BridgeContract.Events.SCAN_PAIRING,
                        requestId = requestId,
                        ok = false,
                        phase = BridgeContract.Phases.ERROR,
                        error = BridgeContract.Errors.CONNECT_FAILED,
                        message = pairingFailureMessage(e),
                    )
                }
            }
        }
    }

    override fun onBridgeOpenPairing(requestId: String) {
        bridge.emitResult(
            type = BridgeContract.Events.OPEN_PAIRING,
            requestId = requestId,
            ok = true,
            phase = BridgeContract.Phases.DONE,
        )
        screen = Screen.Pairing
    }

    // ---- pickAndUpload ----

    override fun onBridgePickAndUpload(requestId: String, options: JSONObject) {
        val pickConfig = resolvePickConfig(options) ?: run {
            bridge.emitResult(
                type = BridgeContract.Events.PICK_AND_UPLOAD,
                requestId = requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.NOT_PAIRED,
            )
            return
        }
        val kind = options.optString(BridgeContract.Options.KIND, BridgeContract.Kind.AUTO)
            .ifBlank { BridgeContract.Kind.AUTO }
        val source = options.optString(BridgeContract.Options.SOURCE, BridgeContract.Source.ANY)
            .ifBlank { BridgeContract.Source.ANY }
        val multiple = options.optBoolean(BridgeContract.Options.MULTIPLE, false)
        val maxCount = options.optInt(BridgeContract.Options.MAX_COUNT, if (multiple) 9 else 1).coerceIn(1, 20)
        val accept = options.optJSONArray(BridgeContract.Options.ACCEPT)?.let { array ->
            (0 until array.length()).mapNotNull { index -> array.optString(index).trim().ifBlank { null } }
        }.orEmpty()
        val maxBytes = options.optLong(BridgeContract.Options.MAX_BYTES, 20L * 1024 * 1024)
        val pending = PendingPick(
            requestId = requestId,
            config = pickConfig,
            kind = kind,
            multiple = multiple,
            maxCount = maxCount,
            accept = accept,
            maxBytes = maxBytes,
        )
        Log.i(TAG, "pickAndUpload source=$source kind=$kind multiple=$multiple max=$maxCount accept=$accept")
        when (source) {
            BridgeContract.Source.CAMERA -> launchCameraForPick(pending)
            BridgeContract.Source.GALLERY -> launchFilePicker(pending, listOf("image/*"))
            BridgeContract.Source.FILES -> launchFilePicker(pending, pending.accept.ifEmpty { listOf("*/*") })
            else -> when (kind) {
                // Web 端「拍照/相册/文件」已自己选过来源，这里不再弹第二次来源选择
                BridgeContract.Kind.IMAGE -> launchFilePicker(pending, listOf("image/*"))
                BridgeContract.Kind.FILE -> launchFilePicker(pending, pending.accept.ifEmpty { listOf("*/*") })
                else -> {
                    pendingPick = pending
                    pickSourceRequest = PickSourceRequest(pending)
                }
            }
        }
    }

    private fun launchFilePicker(pending: PendingPick, mimeTypes: List<String>) {
        pendingPick = pending
        bridgePickerLauncher.launch(PickFilesInput(mimeTypes, pending.multiple))
    }

    private fun resolvePickConfig(options: JSONObject): PairingConfig? {
        val baseUrlRaw = options.optString(BridgeContract.Options.BASE_URL).trim()
        val token = options.optString(BridgeContract.Options.TOKEN).trim()
        if (baseUrlRaw.isNotEmpty() && token.isNotEmpty()) {
            val baseUrl = PairingParser.normalizeBaseUrl(baseUrlRaw) ?: return null
            return PairingConfig(
                baseUrl = baseUrl,
                token = token,
                deviceId = config?.deviceId ?: deviceIdCache,
                deviceName = config?.deviceName ?: deviceNameCache,
                hostName = config?.hostName,
            )
        }
        return config
    }

    private fun choosePickSource(source: String) {
        val request = pickSourceRequest ?: return
        pickSourceRequest = null
        launchPickSource(request.pending, source)
    }

    private fun cancelPickSource() {
        val request = pickSourceRequest
        pickSourceRequest = null
        pendingPick = null
        if (request != null) {
            bridge.emitResult(
                type = BridgeContract.Events.PICK_AND_UPLOAD,
                requestId = request.pending.requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.CANCELLED,
            )
        }
    }

    private fun launchPickSource(pending: PendingPick, source: String) {
        when (source) {
            BridgeContract.Source.CAMERA -> launchCameraForPick(pending)
            BridgeContract.Source.GALLERY -> launchFilePicker(pending, listOf("image/*"))
            else -> launchFilePicker(pending, pending.accept.ifEmpty { listOf("*/*") })
        }
    }

    private fun launchCameraForPick(pending: PendingPick) {
        pendingPick = pending
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            runCatching { cameraPermissionLauncher.launch(Manifest.permission.CAMERA) }.onFailure {
                pendingPick = null
                bridge.emitResult(
                    type = BridgeContract.Events.PICK_AND_UPLOAD,
                    requestId = pending.requestId,
                    ok = false,
                    phase = BridgeContract.Phases.ERROR,
                    error = BridgeContract.Errors.CAMERA_UNAVAILABLE,
                    message = it.message,
                )
            }
            return
        }
        startCameraActivity(pending)
    }

    private fun startCameraActivity(pending: PendingPick) {
        try {
            val output = MediaCapture.createCameraOutput(this)
            pendingCameraOutput = output
            takePictureLauncher.launch(output)
        } catch (e: Exception) {
            pendingPick = null
            pendingCameraOutput = null
            bridge.emitResult(
                type = BridgeContract.Events.PICK_AND_UPLOAD,
                requestId = pending.requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.CAMERA_UNAVAILABLE,
                message = e.message,
            )
        }
    }

    private fun handleCameraPermission(granted: Boolean) {
        val pending = pendingPick
        if (pending == null) return
        if (granted) {
            startCameraActivity(pending)
        } else {
            pendingPick = null
            bridge.emitResult(
                type = BridgeContract.Events.PICK_AND_UPLOAD,
                requestId = pending.requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.PERMISSION_DENIED,
                message = getString(R.string.chooser_camera_permission_denied),
            )
        }
    }

    private fun handleCameraResult(success: Boolean) {
        val pending = pendingPick
        pendingPick = null
        val output = pendingCameraOutput
        pendingCameraOutput = null
        if (pending == null) return
        if (!success || output == null) {
            bridge.emitResult(
                type = BridgeContract.Events.PICK_AND_UPLOAD,
                requestId = pending.requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.CANCELLED,
            )
            return
        }
        uploadPickedFiles(pending, listOf(output))
    }

    private fun handlePickedFiles(uris: List<Uri>) {
        val pending = pendingPick
        pendingPick = null
        pickSourceRequest = null
        if (pending == null) return
        val selected = uris.take(pending.maxCount)
        if (selected.isEmpty()) {
            bridge.emitResult(
                type = BridgeContract.Events.PICK_AND_UPLOAD,
                requestId = pending.requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.CANCELLED,
            )
            return
        }
        uploadPickedFiles(pending, selected)
    }

    private fun uploadPickedFiles(pending: PendingPick, uris: List<Uri>) {
        Log.i(TAG, "upload picked count=${uris.size}")
        bridge.emitResult(
            type = BridgeContract.Events.PICK_AND_UPLOAD,
            requestId = pending.requestId,
            ok = true,
            phase = BridgeContract.Phases.PICKED,
            extra = JSONObject().put("count", uris.size),
        )
        lifecycleScope.launch {
            val attachments = JSONArray()
            var failureError: String? = null
            var failureMessage: String? = null
            for ((index, uri) in uris.withIndex()) {
                try {
                    val file = withContext(Dispatchers.IO) { UploadClient.describe(this@MainActivity, uri) }
                    if (pending.maxBytes > 0 && file.size > pending.maxBytes) {
                        failureError = BridgeContract.Errors.TOO_LARGE
                        failureMessage = getString(
                            R.string.upload_too_large,
                            (pending.maxBytes / (1024 * 1024)).toInt(),
                        )
                        break
                    }
                    val uploadKind = when (pending.kind) {
                        BridgeContract.Kind.IMAGE -> "image"
                        BridgeContract.Kind.FILE -> "file"
                        else -> if ((file.mime ?: "").startsWith("image/")) "image" else "file"
                    }
                    bridge.emitResult(
                        type = BridgeContract.Events.PICK_AND_UPLOAD,
                        requestId = pending.requestId,
                        ok = true,
                        phase = BridgeContract.Phases.UPLOAD,
                        extra = JSONObject().put("index", index).put("total", uris.size).put("percent", 0),
                    )
                    val attachment = withContext(Dispatchers.IO) {
                        UploadClient.upload(this@MainActivity, pending.config, file, uploadKind) { uploaded, total ->
                            val percent = if (total > 0) ((uploaded * 100) / total).toInt() else 0
                            bridge.emitResult(
                                type = BridgeContract.Events.PICK_AND_UPLOAD,
                                requestId = pending.requestId,
                                ok = true,
                                phase = BridgeContract.Phases.UPLOAD,
                                extra = JSONObject()
                                    .put("index", index)
                                    .put("total", uris.size)
                                    .put("percent", percent),
                            )
                        }
                    }
                    attachments.put(attachment)
                    bridge.emitResult(
                        type = BridgeContract.Events.PICK_AND_UPLOAD,
                        requestId = pending.requestId,
                        ok = true,
                        phase = BridgeContract.Phases.UPLOAD,
                        extra = JSONObject().put("index", index).put("total", uris.size).put("percent", 100),
                    )
                } catch (e: GatewayException) {
                    failureError = BridgeContract.Errors.UPLOAD_FAILED
                    failureMessage = e.message
                    break
                } catch (e: SecurityException) {
                    failureError = BridgeContract.Errors.PERMISSION_DENIED
                    failureMessage = e.message
                    break
                } catch (e: Exception) {
                    failureError = BridgeContract.Errors.UPLOAD_FAILED
                    failureMessage = e.message
                    break
                }
            }
            val extra = JSONObject().put("attachments", attachments)
            if (failureError == null) {
                Log.i(TAG, "upload done count=${attachments.length()}")
                bridge.emitResult(
                    type = BridgeContract.Events.PICK_AND_UPLOAD,
                    requestId = pending.requestId,
                    ok = true,
                    phase = BridgeContract.Phases.DONE,
                    extra = extra,
                )
            } else {
                Log.w(
                    TAG,
                    "upload failed after ${attachments.length()} ok: error=$failureError message=$failureMessage",
                )
                bridge.emitResult(
                    type = BridgeContract.Events.PICK_AND_UPLOAD,
                    requestId = pending.requestId,
                    ok = false,
                    phase = BridgeContract.Phases.ERROR,
                    error = failureError,
                    message = failureMessage,
                    extra = extra,
                )
            }
        }
    }

    // ---- download ----

    override fun onBridgeDownload(requestId: String, options: JSONObject) {
        val url = options.optString(BridgeContract.Options.URL).trim()
        if (url.isEmpty() || !(url.startsWith("http://") || url.startsWith("https://"))) {
            bridge.emitResult(
                type = BridgeContract.Events.DOWNLOAD,
                requestId = requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.INVALID_REQUEST,
            )
            return
        }
        val filename = options.optString(BridgeContract.Options.FILENAME).trim().ifEmpty { null }
        val mime = options.optString(BridgeContract.Options.MIME).trim().ifEmpty { null }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && !hasLegacyStoragePermission()) {
            pendingStorageDownload = PendingDownload(requestId, url, filename, mime)
            runCatching { storagePermissionLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE) }
            return
        }
        startDownload(requestId, url, filename, mime)
    }

    private fun hasLegacyStoragePermission(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
            PackageManager.PERMISSION_GRANTED

    private fun handleStoragePermission(granted: Boolean) {
        val pending = pendingStorageDownload
        pendingStorageDownload = null
        if (pending == null) return
        if (granted) {
            startDownload(pending.requestId, pending.url, pending.filename, pending.mime)
        } else {
            bridge.emitResult(
                type = BridgeContract.Events.DOWNLOAD,
                requestId = pending.requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.PERMISSION_DENIED,
                message = getString(R.string.download_storage_denied),
            )
        }
    }

    /** WebView 里直接点击下载链接时调用（没有 requestId）。 */
    fun startWebViewDownload(url: String, suggestedName: String?, mime: String?) {
        startDownload(null, url, suggestedName, mime)
    }

    /** WebView 内部触发 data: URL 下载时的兜底保存入口。 */
    fun startDataUrlDownload(dataUrl: String, suggestedName: String?, mime: String?) {
        startDataUrlDownloadInternal("dl_${System.currentTimeMillis()}", dataUrl, suggestedName, mime)
    }

    override fun onBridgeSaveDataUrl(
        requestId: String,
        dataUrl: String,
        filename: String?,
        mime: String?,
    ) {
        startDataUrlDownloadInternal(
            requestId.ifBlank { "dl_${System.currentTimeMillis()}" },
            dataUrl,
            filename,
            mime,
        )
    }

    /** blob 下载兜底：保存 data URL 到系统「下载」目录并显示通知。 */
    private fun startDataUrlDownloadInternal(
        requestId: String,
        dataUrl: String,
        filename: String?,
        mime: String?,
    ) {
        Log.i(TAG, "download(data) start requestId=$requestId name=$filename chars=${dataUrl.length}")
        lifecycleScope.launch {
            var displayName = filename ?: "download"
            var notificationId = Notifications.downloadNotificationId(displayName)
            try {
                val result = FileDownloader.saveDataUrl(
                    context = this@MainActivity,
                    dataUrl = dataUrl,
                    suggestedName = filename,
                    mimeHint = mime,
                    onStart = { name ->
                        displayName = name
                        notificationId = Notifications.downloadNotificationId(name)
                        runOnUiThread {
                            Toast.makeText(
                                this@MainActivity,
                                getString(R.string.download_started, name),
                                Toast.LENGTH_SHORT,
                            ).show()
                        }
                        postDownloadNotification(notificationId, displayName, 0, -1)
                    },
                    onProgress = { received, total ->
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastNotificationAt > 500) {
                            lastNotificationAt = now
                            postDownloadNotification(notificationId, displayName, received, total)
                        }
                    },
                )
                postDownloadDone(notificationId, result)
                Log.i(
                    TAG,
                    "download(data) done ${result.displayName} ${result.bytes}B uri=${result.localUri}",
                )
            } catch (e: Exception) {
                Log.w(TAG, "download(data) failed ${e.javaClass.simpleName}: ${e.message}")
                postDownloadFailed(notificationId, displayName)
                runOnUiThread {
                    Toast.makeText(this@MainActivity, R.string.download_failed, Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    fun guessWebViewFileName(url: String, contentDisposition: String?, mime: String?): String =
        FileDownloader.sanitizeFilename(URLUtil.guessFileName(url, contentDisposition, mime))

    private var lastNotificationAt: Long = 0

    private fun startDownload(
        requestId: String?,
        url: String,
        filename: String?,
        mime: String?,
    ) {
        Log.i(TAG, "download start requestId=${requestId ?: "-"} url=${url.substringBefore('?')} name=$filename")
        lifecycleScope.launch {
            var displayName = filename ?: "download"
            var notificationId = Notifications.downloadNotificationId(displayName)
            try {
                val result = FileDownloader.download(
                    context = this@MainActivity,
                    url = url,
                    suggestedName = filename,
                    mimeHint = mime,
                    config = config,
                    onStart = { name ->
                        displayName = name
                        notificationId = Notifications.downloadNotificationId(name)
                        if (requestId != null) {
                            bridge.emitResult(
                                type = BridgeContract.Events.DOWNLOAD,
                                requestId = requestId,
                                ok = true,
                                phase = BridgeContract.Phases.START,
                                extra = JSONObject().put("filename", name),
                            )
                        } else {
                            runOnUiThread {
                                Toast.makeText(
                                    this@MainActivity,
                                    getString(R.string.download_started, name),
                                    Toast.LENGTH_SHORT,
                                ).show()
                            }
                        }
                        postDownloadNotification(notificationId, displayName, 0, -1)
                    },
                    onProgress = { received, total ->
                        if (requestId != null) {
                            bridge.emitResult(
                                type = BridgeContract.Events.DOWNLOAD,
                                requestId = requestId,
                                ok = true,
                                phase = BridgeContract.Phases.PROGRESS,
                                extra = JSONObject()
                                    .put("received", received)
                                    .put("total", total),
                            )
                        }
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastNotificationAt > 500) {
                            lastNotificationAt = now
                            postDownloadNotification(notificationId, displayName, received, total)
                        }
                    },
                )
                if (requestId != null) {
                    bridge.emitResult(
                        type = BridgeContract.Events.DOWNLOAD,
                        requestId = requestId,
                        ok = true,
                        phase = BridgeContract.Phases.DONE,
                        extra = JSONObject()
                            .put("filename", result.displayName)
                            .put("localUri", result.localUri.toString())
                            .put("bytes", result.bytes),
                    )
                }
                postDownloadDone(notificationId, result)
                Log.i(TAG, "download done ${result.displayName} ${result.bytes}B uri=${result.localUri}")
            } catch (e: GatewayException) {
                Log.w(TAG, "download failed kind=${e.kind} http=${e.httpCode} message=${e.message}")
                val errorCode = when (e.kind) {
                    GatewayException.Kind.Unauthorized -> "unauthorized"
                    GatewayException.Kind.Http -> "http"
                    else -> BridgeContract.Errors.NETWORK
                }
                if (requestId != null) {
                    bridge.emitResult(
                        type = BridgeContract.Events.DOWNLOAD,
                        requestId = requestId,
                        ok = false,
                        phase = BridgeContract.Phases.ERROR,
                        error = errorCode,
                        message = e.message,
                    )
                }
                postDownloadFailed(notificationId, displayName)
            } catch (e: Exception) {
                Log.w(TAG, "download failed ${e.javaClass.simpleName}: ${e.message}")
                if (requestId != null) {
                    bridge.emitResult(
                        type = BridgeContract.Events.DOWNLOAD,
                        requestId = requestId,
                        ok = false,
                        phase = BridgeContract.Phases.ERROR,
                        error = BridgeContract.Errors.NETWORK,
                        message = e.message,
                    )
                }
                postDownloadFailed(notificationId, displayName)
            }
        }
    }

    private fun postDownloadNotification(id: Int, name: String, received: Long, total: Long) {
        Notifications.post(this, id, Notifications.downloadProgress(this, name, received, total))
    }

    private fun postDownloadDone(id: Int, result: com.myprogram.dsh_remote.data.DownloadResult) {
        Notifications.post(this, id, Notifications.downloadDone(this, result.displayName, result.localUri, result.mime))
    }

    private fun postDownloadFailed(id: Int, name: String) {
        Notifications.post(this, id, Notifications.downloadFailed(this, name))
    }

    // ---- 应用内文件预览（内部扩展桥方法：renderPdf / openFile） ----

    private fun emitPreviewError(
        requestId: String,
        type: String,
        error: String,
        message: String? = null,
    ) {
        bridge.emitResult(
            type = type,
            requestId = requestId,
            ok = false,
            phase = BridgeContract.Phases.ERROR,
            error = error,
            message = message,
        )
    }

    /** 只允许当前配对网关同源的下载地址（可带 token 查询参数）。 */
    private fun validatedPreviewUrl(raw: String): String? {
        val gateway = config ?: return null
        val text = raw.trim()
        if (text.isEmpty()) return null
        return if (PreviewPolicy.isAllowedUrl(text, gateway.baseUrl)) text else null
    }

    private fun previewRenderWidth(): Int =
        PreviewPolicy.targetRenderWidth(resources.displayMetrics.widthPixels)

    /** 渲染 PDF 为 JPEG data URL 列表（应用内预览，不写公共目录）。 */
    override fun onBridgeRenderPdf(requestId: String, options: JSONObject) {
        val url = options.optString(BridgeContract.Options.URL).trim()
        val name = options.optString(BridgeContract.Options.NAME).trim().ifEmpty { null }
        val maxPages = PreviewPolicy.clampMaxPages(
            options.optInt(BridgeContract.Options.MAX_PAGES, PreviewPolicy.DEFAULT_MAX_PAGES),
        )
        Log.i(
            TAG,
            "renderPdf requestId=$requestId url=${url.substringBefore('?')} " +
                "name=$name maxPages=$maxPages",
        )
        val gateway = config
        if (gateway == null) {
            emitPreviewError(
                requestId,
                BridgeContract.Events.RENDER_PDF,
                BridgeContract.Errors.NOT_PAIRED,
                getString(R.string.preview_not_paired),
            )
            return
        }
        if (validatedPreviewUrl(url) == null) {
            emitPreviewError(
                requestId,
                BridgeContract.Events.RENDER_PDF,
                BridgeContract.Errors.INVALID_REQUEST,
                getString(R.string.preview_invalid_url),
            )
            return
        }
        lifecycleScope.launch {
            bridge.emitResult(
                type = BridgeContract.Events.RENDER_PDF,
                requestId = requestId,
                ok = true,
                phase = BridgeContract.Phases.START,
            )
            try {
                val downloaded = withContext(Dispatchers.IO) {
                    FileDownloader.downloadBytes(
                        url = url,
                        suggestedName = name,
                        mimeHint = null,
                        config = gateway,
                        maxBytes = PreviewPolicy.MAX_BYTES,
                    )
                }
                if (!PreviewPolicy.hasPdfMagic(downloaded.bytes)) {
                    throw IllegalArgumentException(getString(R.string.preview_not_pdf))
                }
                val width = previewRenderWidth()
                val result = withContext(Dispatchers.IO) {
                    PdfPreviewRenderer.render(
                        context = this@MainActivity,
                        bytes = downloaded.bytes,
                        maxPages = maxPages,
                        targetWidth = width,
                    ) { page ->
                        bridge.emitResult(
                            type = BridgeContract.Events.RENDER_PDF,
                            requestId = requestId,
                            ok = true,
                            phase = BridgeContract.Phases.PROGRESS,
                            extra = JSONObject().put("page", page),
                        )
                    }
                }
                val pages = JSONArray()
                result.pages.forEach { page -> pages.put(page) }
                bridge.emitResult(
                    type = BridgeContract.Events.RENDER_PDF,
                    requestId = requestId,
                    ok = true,
                    phase = BridgeContract.Phases.DONE,
                    extra = JSONObject().apply {
                        put("pages", pages)
                        put("count", result.count)
                        put("truncated", result.truncated)
                        put("name", downloaded.name)
                    },
                )
                Log.i(
                    TAG,
                    "renderPdf done count=${result.count} truncated=${result.truncated} " +
                        "width=$width bytes=${downloaded.bytes.size}",
                )
            } catch (e: DownloadTooLargeException) {
                Log.w(TAG, "renderPdf too large limit=${e.limitBytes}")
                emitPreviewError(
                    requestId,
                    BridgeContract.Events.RENDER_PDF,
                    BridgeContract.Errors.TOO_LARGE,
                    getString(R.string.preview_too_large),
                )
            } catch (e: GatewayException) {
                Log.w(TAG, "renderPdf download failed kind=${e.kind} http=${e.httpCode}")
                emitPreviewError(
                    requestId,
                    BridgeContract.Events.RENDER_PDF,
                    BridgeContract.Errors.DOWNLOAD_FAILED,
                    e.message,
                )
            } catch (e: Exception) {
                Log.w(TAG, "renderPdf failed ${e.javaClass.simpleName}: ${e.message}")
                emitPreviewError(
                    requestId,
                    BridgeContract.Events.RENDER_PDF,
                    BridgeContract.Errors.RENDER_FAILED,
                    e.message ?: getString(R.string.preview_render_failed),
                )
            }
        }
    }

    /** 下载到预览缓存并用系统应用打开（FileProvider + ACTION_VIEW）。 */
    override fun onBridgeOpenFile(requestId: String, options: JSONObject) {
        val rawUrl = options.optString(BridgeContract.Options.URL).trim()
        val rawName = options.optString(BridgeContract.Options.NAME).trim().ifEmpty { null }
        val name = PreviewPolicy.sanitizeFileName(rawName)
        val mimeHint = options.optString(BridgeContract.Options.MIME).trim().ifEmpty { null }
        Log.i(
            TAG,
            "openFile requestId=$requestId url=${rawUrl.substringBefore('?')} name=$name mime=$mimeHint",
        )
        val gateway = config
        if (gateway == null) {
            emitPreviewError(
                requestId,
                BridgeContract.Events.OPEN_FILE,
                BridgeContract.Errors.NOT_PAIRED,
                getString(R.string.preview_not_paired),
            )
            return
        }
        if (validatedPreviewUrl(rawUrl) == null) {
            emitPreviewError(
                requestId,
                BridgeContract.Events.OPEN_FILE,
                BridgeContract.Errors.INVALID_REQUEST,
                getString(R.string.preview_invalid_url),
            )
            return
        }
        lifecycleScope.launch {
            try {
                val file = withContext(Dispatchers.IO) {
                    FileDownloader.downloadToPreviewCache(
                        context = this@MainActivity,
                        url = rawUrl,
                        suggestedName = name,
                        mimeHint = mimeHint,
                        config = gateway,
                        maxBytes = PreviewPolicy.MAX_BYTES,
                    )
                }
                val mime = PreviewPolicy.guessMime(file.name, mimeHint)
                val authority = "${packageName}.files"
                val uri = FileProvider.getUriForFile(this@MainActivity, authority, file)
                val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, mime)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                val handlers = packageManager.queryIntentActivities(
                    viewIntent,
                    PackageManager.MATCH_DEFAULT_ONLY,
                )
                val chooserTitle = getString(R.string.web_open_with)
                val target = if (handlers.size <= 1) {
                    viewIntent
                } else {
                    Intent.createChooser(viewIntent, chooserTitle).apply {
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                }
                try {
                    startActivity(target)
                } catch (e: ActivityNotFoundException) {
                    Log.w(TAG, "openFile no handler name=${file.name} mime=$mime")
                    emitPreviewError(
                        requestId,
                        BridgeContract.Events.OPEN_FILE,
                        BridgeContract.Errors.NO_HANDLER,
                        getString(R.string.web_no_handler),
                    )
                    return@launch
                }
                if (handlers.isEmpty()) {
                    emitPreviewError(
                        requestId,
                        BridgeContract.Events.OPEN_FILE,
                        BridgeContract.Errors.NO_HANDLER,
                        getString(R.string.web_no_handler),
                    )
                } else {
                    bridge.emitResult(
                        type = BridgeContract.Events.OPEN_FILE,
                        requestId = requestId,
                        ok = true,
                        phase = BridgeContract.Phases.DONE,
                        extra = JSONObject().apply {
                            put("name", file.name)
                            put("mime", mime)
                            put("handlers", handlers.size)
                        },
                    )
                }
                Log.i(
                    TAG,
                    "openFile done name=${file.name} mime=$mime handlers=${handlers.size} " +
                        "cache=${file.parentFile?.name}",
                )
            } catch (e: DownloadTooLargeException) {
                Log.w(TAG, "openFile too large limit=${e.limitBytes}")
                emitPreviewError(
                    requestId,
                    BridgeContract.Events.OPEN_FILE,
                    BridgeContract.Errors.DOWNLOAD_FAILED,
                    getString(R.string.preview_too_large),
                )
            } catch (e: GatewayException) {
                Log.w(TAG, "openFile download failed kind=${e.kind} http=${e.httpCode}")
                emitPreviewError(
                    requestId,
                    BridgeContract.Events.OPEN_FILE,
                    BridgeContract.Errors.DOWNLOAD_FAILED,
                    e.message,
                )
            } catch (e: Exception) {
                Log.w(TAG, "openFile failed ${e.javaClass.simpleName}: ${e.message}")
                emitPreviewError(
                    requestId,
                    BridgeContract.Events.OPEN_FILE,
                    BridgeContract.Errors.DOWNLOAD_FAILED,
                    e.message,
                )
            }
        }
    }

    // ---- 通知监听开关（Bridge） ----

    override fun onBridgeSetNotificationWatch(enabled: Boolean, requestId: String) {
        if (!enabled) {
            stopWatchInternal(requestId)
            return
        }
        if (config == null) {
            bridge.emitResult(
                type = BridgeContract.Events.START_NOTIFICATION_WATCH,
                requestId = requestId,
                ok = false,
                phase = BridgeContract.Phases.ERROR,
                error = BridgeContract.Errors.NOT_PAIRED,
            )
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            pendingWatchRequestId = requestId
            // 已有权限弹窗在途（例如进入 Web 页时主动申请）：等结果统一处理，避免弹两次
            if (notificationPermissionInFlight) return
            notificationPermissionInFlight = true
            runCatching { notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) }
                .onFailure {
                    notificationPermissionInFlight = false
                    pendingWatchRequestId = null
                    bridge.emitResult(
                        type = BridgeContract.Events.START_NOTIFICATION_WATCH,
                        requestId = requestId,
                        ok = false,
                        phase = BridgeContract.Phases.ERROR,
                        error = BridgeContract.Errors.PERMISSION_DENIED,
                        message = it.message,
                    )
                }
            return
        }
        startWatchInternal(requestId)
    }

    // ---- 工具 ----

    /** 连接失败 → 可操作中文诊断（含服务端 hints、已尝试地址）。 */
    fun pairingFailureMessage(error: Throwable): String = connectDiagnosticText(this, error)

    // ---- 内部数据 ----

    data class PendingPick(
        val requestId: String,
        val config: PairingConfig,
        val kind: String,
        val multiple: Boolean,
        val maxCount: Int,
        val accept: List<String>,
        val maxBytes: Long,
    )

    data class PickSourceRequest(val pending: PendingPick)

    data class PendingDownload(
        val requestId: String,
        val url: String,
        val filename: String?,
        val mime: String?,
    )
}
