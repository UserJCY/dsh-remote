package com.myprogram.dsh_remote.ui.web

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature
import com.myprogram.dsh_remote.BuildConfig
import com.myprogram.dsh_remote.MainActivity
import com.myprogram.dsh_remote.R
import com.myprogram.dsh_remote.bridge.BridgeContract
import com.myprogram.dsh_remote.data.FileDownloader
import com.myprogram.dsh_remote.data.GatewayApi
import com.myprogram.dsh_remote.data.GatewayResolver
import com.myprogram.dsh_remote.data.PairingConfig
import com.myprogram.dsh_remote.data.WebNavAction
import com.myprogram.dsh_remote.data.WebNavPolicy
import java.net.URLEncoder
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** WebView 页面自身故障（网关已可达，但页面渲染/加载异常）。 */
internal sealed interface PageFailure {
    /** 主文档网络错误。 */
    data class Network(val message: String?) : PageFailure

    /** 令牌失效（HTTP 401/403）。 */
    data object Unauthorized : PageFailure

    /** 页面加载完成但长时间没有渲染出内容（WebView 黑屏兜底）。 */
    data object NotRendered : PageFailure

    /** WebView 渲染进程崩溃。 */
    data object RendererCrashed : PageFailure
}

private const val TAG = "DshRemoteWeb"

/** 页面加载完成后，等待页面真正渲染出内容的超时。 */
private const val PAGE_READY_TIMEOUT_MS = 15_000L
private const val PAGE_READY_POLL_MS = 400L

/** 页面已显示后的健康检查间隔。 */
private const val HEALTH_POLL_INTERVAL_MS = 20_000L

/** 连接失败后的自动重试间隔。 */
private const val GATE_RETRY_DELAY_MS = 4_000L

/** 判断页面是否已经渲染出 App 内容（不是启动占位、也不是空白）。 */
private const val PAGE_RENDERED_PROBE = (
    "(function(){try{" +
        "if(window.__dshRemoteReady===true)return true;" +
        "var a=document.getElementById('app');" +
        "if(!a||!a.children||a.children.length===0)return false;" +
        "var b=a.querySelector('.boot');" +
        "if(b&&!b.classList.contains('boot-error'))return false;" +
        "return true" +
        "}catch(e){return false}})()"
    )

/** 连接门状态。 */
private sealed interface Gate {
    /** 正在解析地址 / 重连。 */
    data class Checking(val stage: GatewayResolver.Stage?, val reconnect: Boolean = false) : Gate

    /** 网关可用址。 */
    data class Ready(val config: PairingConfig) : Gate

    /** 所有地址都不可用。 */
    data class Failed(val failure: GatewayResolver.Result.Failed) : Gate
}

private data class WebContextMenu(val url: String, val isImage: Boolean)

/**
 * 全屏 WebView 外壳：加载网关提供的移动 Web UI（/m/）。
 *
 * 与旧版不同，WebView 只在连接门确认「电脑可达」后才创建：
 *  - 保存地址失效（电脑 DHCP 换地址）时先 UDP 重新发现，再加载新地址；
 *  - 连不上时显示明确的连接页并自动重试，不会再出现一片黑屏；
 *  - 页面加载后若长时间空白 / 渲染进程崩溃，也有整页提示与重试。
 */
@Composable
fun WebScreen(
    activity: MainActivity,
    config: PairingConfig,
    pendingOpenSessionId: String?,
    onOpenSessionConsumed: () -> Unit,
    onRepair: () -> Unit,
) {
    val context = LocalContext.current
    val bridge = activity.bridge
    val dark = isSystemInDarkTheme()
    val scope = rememberCoroutineScope()

    var gate by remember { mutableStateOf<Gate>(Gate.Checking(null)) }
    var webConfig by remember { mutableStateOf<PairingConfig?>(null) }
    var webView by remember { mutableStateOf<WebView?>(null) }
    var webEpoch by remember { mutableIntStateOf(0) }
    var attemptNo by remember { mutableIntStateOf(0) }
    var pageLoading by remember { mutableStateOf(true) }
    var pageReady by remember { mutableStateOf(false) }
    var pageFailure by remember { mutableStateOf<PageFailure?>(null) }
    var rendererCrashed by remember { mutableStateOf(false) }
    var contextMenu by remember { mutableStateOf<WebContextMenu?>(null) }

    // ---- 连接门：解析可用地址（必要时局域网重新发现） ----
    LaunchedEffect(config.baseUrl, config.token, attemptNo) {
        val stillReady = gate as? Gate.Ready
        if (stillReady != null && stillReady.config.baseUrl == config.baseUrl) return@LaunchedEffect
        gate = Gate.Checking(null)
        val result = activity.resolveGateway(config) { stage ->
            gate = Gate.Checking(stage)
        }
        gate = when (result) {
            is GatewayResolver.Result.Ready -> Gate.Ready(result.config)
            is GatewayResolver.Result.Failed -> Gate.Failed(result)
        }
    }

    // ---- 连上后绑定 WebView 使用的地址（换地址会重建 WebView） ----
    LaunchedEffect(gate) {
        val ready = gate as? Gate.Ready ?: return@LaunchedEffect
        val current = webConfig
        if (current == null || current.baseUrl != ready.config.baseUrl) {
            webConfig = ready.config
        }
    }

    // ---- 失败时自动重试（只在前台） ----
    LaunchedEffect(gate, activity.appResumed) {
        val failed = gate as? Gate.Failed ?: return@LaunchedEffect
        if (!activity.appResumed) return@LaunchedEffect
        Log.i(TAG, "gate failed kind=${failed.failure.kind}, retry in ${GATE_RETRY_DELAY_MS}ms")
        delay(GATE_RETRY_DELAY_MS)
        attemptNo += 1
    }

    // ---- 已连接时的健康检查：电脑换地址/断网后自动重新发现并重载 ----
    LaunchedEffect(gate, activity.appResumed) {
        val ready = gate as? Gate.Ready ?: return@LaunchedEffect
        if (!activity.appResumed) return@LaunchedEffect
        while (true) {
            delay(HEALTH_POLL_INTERVAL_MS)
            val reachable = withContext(Dispatchers.IO) {
                runCatching {
                    GatewayApi.health(ready.config.baseUrl, 2_000, 2_500).ok
                }.getOrDefault(false)
            }
            if (!reachable) {
                Log.w(TAG, "gateway unreachable, re-resolving ${ready.config.baseUrl}")
                gate = Gate.Checking(null, reconnect = true)
                attemptNo += 1
                return@LaunchedEffect
            }
        }
    }

    // ---- 网络切换（Wi-Fi 换网/重连）：地址可能跟着变，立刻重新确认，不等健康检查 ----
    LaunchedEffect(activity.networkEpoch) {
        if (activity.networkEpoch == 0) return@LaunchedEffect
        val ready = gate as? Gate.Ready ?: return@LaunchedEffect
        Log.i(TAG, "network changed (epoch=${activity.networkEpoch}), re-resolving ${ready.config.baseUrl}")
        gate = Gate.Checking(null, reconnect = true)
        attemptNo += 1
    }

    // ---- 通知权限 / 后台通知 ----
    LaunchedEffect(webConfig) {
        if (webConfig != null) activity.requestNotificationsPermissionIfNeeded()
    }

    // ---- 通知点击深链 ----
    LaunchedEffect(pendingOpenSessionId, pageReady) {
        val sessionId = pendingOpenSessionId
        val ready = webConfig
        if (sessionId.isNullOrBlank() || !pageReady || ready == null) return@LaunchedEffect
        val view = webView
        if (view != null) {
            view.evaluateJavascript("typeof window.DshRemoteNative !== 'undefined'") { result ->
                if (result == "true") {
                    bridge.emitEvent("openSession", JSONObject().put("sessionId", sessionId))
                } else {
                    runCatching {
                        view.loadUrl("${ready.baseUrl}/m/#/session/$sessionId")
                    }
                }
            }
        }
        onOpenSessionConsumed()
    }

    BackHandler {
        val view = webView
        if (view != null && rendererCrashed.not() && view.canGoBack()) {
            view.goBack()
        } else {
            activity.finish()
        }
    }

    /** 释放一个 WebView（销毁前解绑桥）。 */
    fun releaseWebView(view: WebView) {
        Log.i(TAG, "release webview")
        runCatching { bridge.detach(view) }
        runCatching {
            view.stopLoading()
            view.destroy()
        }
        if (webView === view) webView = null
    }

    /** 重载页面（页面故障时的重试）。 */
    fun retryPage() {
        Log.i(TAG, "retry page failure=$pageFailure")
        when (pageFailure) {
            PageFailure.RendererCrashed -> {
                rendererCrashed = false
                webEpoch += 1
            }

            else -> {
                val target = webConfig
                val view = webView
                if (target != null && view != null && rendererCrashed.not()) {
                    pageLoading = true
                    pageReady = false
                    view.loadUrl(buildLoadUrl(target))
                } else {
                    rendererCrashed = false
                    webEpoch += 1
                }
            }
        }
        pageFailure = null
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        val shell = webConfig
        if (shell != null && !rendererCrashed) {
            key(webEpoch, shell.baseUrl) {
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        WebView(ctx).apply {
                            bgColor(dark)
                            configureWebView(this)
                            webViewClient = buildWebViewClient(
                                onPageStarted = {
                                    pageLoading = true
                                    pageReady = false
                                },
                                onPageFinished = { view ->
                                    pageLoading = false
                                    if (view != null) {
                                        scope.launch {
                                            val rendered = awaitPageRendered(view)
                                            // 页面可能已被重建/销毁：旧 WebView 的探测结果丢弃。
                                            if (webView !== view) return@launch
                                            if (rendered) {
                                                pageReady = true
                                                pageFailure = null
                                            } else {
                                                Log.w(TAG, "page rendered probe timed out")
                                                pageFailure = PageFailure.NotRendered
                                            }
                                        }
                                    }
                                },
                                onFailure = { failure -> pageFailure = failure },
                                onRenderGone = {
                                    pageFailure = PageFailure.RendererCrashed
                                    pageLoading = false
                                    rendererCrashed = true
                                },
                                onNavigation = { uri, isForMainFrame ->
                                    handleNavigation(context, shell, uri, isForMainFrame) {
                                        val name = WebNavPolicy.suggestFilename(uri.toString())
                                        val mime = name?.let { FileDownloader.guessMime(it) }
                                        activity.startWebViewDownload(uri.toString(), name, mime)
                                    }
                                },
                            )
                            webChromeClient = object : WebChromeClient() {
                                // ANDROID-BRIDGE.md §5：上传走原生桥，不让 WebView 弹文件选择器
                                override fun onShowFileChooser(
                                    webView: WebView?,
                                    filePathCallback: android.webkit.ValueCallback<Array<Uri>>?,
                                    fileChooserParams: android.webkit.WebChromeClient.FileChooserParams?,
                                ): Boolean = false
                            }
                            setDownloadListener { url, _, contentDisposition, mimeType, _ ->
                                handleWebDownload(
                                    activity = activity,
                                    context = context,
                                    webView = this,
                                    url = url,
                                    contentDisposition = contentDisposition,
                                    mimeType = mimeType,
                                )
                            }
                            setOnLongClickListener {
                                val hit = hitTestResult
                                val extra = hit.extra
                                when (hit.type) {
                                    WebView.HitTestResult.IMAGE_TYPE,
                                    WebView.HitTestResult.IMAGE_ANCHOR_TYPE,
                                    -> {
                                        if (extra.isNullOrBlank()) false else {
                                            contextMenu = WebContextMenu(extra, true)
                                            true
                                        }
                                    }

                                    WebView.HitTestResult.SRC_ANCHOR_TYPE -> {
                                        if (extra.isNullOrBlank()) false else {
                                            contextMenu = WebContextMenu(extra, false)
                                            true
                                        }
                                    }

                                    else -> false
                                }
                            }
                            bridge.attach(this)
                            // 注入 window.DshRemote（ANDROID-BRIDGE.md §1，仅此一个原生对象）
                            addJavascriptInterface(bridge, BridgeContract.JS_INTERFACE)
                            val target = buildLoadUrl(shell)
                            Log.i(
                                TAG,
                                "load ${shell.baseUrl}/m/ (tokenQuery=${target.contains("token=")}) " +
                                    "cookie=${!CookieManager.getInstance().getCookie(shell.baseUrl).isNullOrBlank()}",
                            )
                            pageLoading = true
                            pageReady = false
                            pageFailure = null
                            loadUrl(target)
                        }.also { webView = it }
                    },
                    update = { view -> webView = view },
                    onRelease = { view -> releaseWebView(view) },
                )
            }
        }

        when {
            shell == null && gate is Gate.Failed -> GatewayFailureScreen(
                failure = (gate as Gate.Failed).failure,
                onRetry = { attemptNo += 1 },
                onRepair = onRepair,
            )

            shell == null -> GatewayCheckingScreen(statusText = stageText(gate))

            else -> {
                val failure = pageFailure
                when {
                    failure != null -> PageFailureOverlay(
                        failure = failure,
                        onRetry = { retryPage() },
                        onRepair = onRepair,
                    )

                    gate is Gate.Failed -> GatewayReconnectBanner(
                        statusText = stringResource(R.string.web_error_title),
                        failed = true,
                        onRetry = { attemptNo += 1 },
                    )

                    gate is Gate.Checking -> {
                        val checking = gate as Gate.Checking
                        GatewayReconnectBanner(
                            statusText = if (checking.reconnect) {
                                stringResource(R.string.gate_reconnecting)
                            } else {
                                stageText(gate)
                            },
                            failed = false,
                            onRetry = { attemptNo += 1 },
                        )
                    }
                }
            }
        }

        if (pageLoading && pageFailure == null && shell != null) {
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth().align(Alignment.TopCenter))
        }
    }

    // 长按图片/链接：保存或复制
    contextMenu?.let { menu ->
        AlertDialog(
            onDismissRequest = { contextMenu = null },
            title = {
                Text(
                    stringResource(
                        if (menu.isImage) R.string.web_image_title else R.string.web_link_title,
                    ),
                )
            },
            text = {
                Column {
                    Text(
                        text = menu.url,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.height(10.dp))
                    TextButton(
                        onClick = {
                            contextMenu = null
                            val name = menu.url.substringAfterLast('/').substringBefore('?').ifBlank { null }
                            val mime = if (menu.isImage) {
                                FileDownloader.guessMime(name ?: "image.png").let {
                                    if (it.startsWith("image/")) it else "image/*"
                                }
                            } else {
                                null
                            }
                            activity.startWebViewDownload(menu.url, name, mime)
                        },
                    ) {
                        Text(
                            stringResource(
                                if (menu.isImage) R.string.web_save_image else R.string.web_download_link,
                            ),
                        )
                    }
                    TextButton(
                        onClick = {
                            contextMenu = null
                            val clipboard = context.getSystemService(ClipboardManager::class.java)
                            clipboard?.setPrimaryClip(ClipData.newPlainText("url", menu.url))
                            Toast.makeText(context, R.string.web_link_copied, Toast.LENGTH_SHORT).show()
                        },
                    ) {
                        Text(stringResource(R.string.common_copy))
                    }
                }
            },
            confirmButton = {},
            dismissButton = {
                TextButton(onClick = { contextMenu = null }) {
                    Text(stringResource(R.string.common_cancel))
                }
            },
        )
    }
}

/** 连接页上展示的阶段文案。 */
@Composable
private fun stageText(gate: Gate): String {
    val stage = (gate as? Gate.Checking)?.stage
    return when (stage) {
        is GatewayResolver.Stage.Trying -> stringResource(
            R.string.gate_trying,
            GatewayResolver.addressLabel(stage.address),
        )

        GatewayResolver.Stage.Discovering -> stringResource(R.string.gate_discovering)
        else -> stringResource(R.string.gate_connecting)
    }
}

/** 探测页面是否已经渲染出内容；超时视为没渲染出来（黑屏兜底）。 */
private suspend fun awaitPageRendered(view: WebView): Boolean {
    val deadline = SystemClock.elapsedRealtime() + PAGE_READY_TIMEOUT_MS
    while (SystemClock.elapsedRealtime() < deadline) {
        if (isPageRendered(view)) return true
        delay(PAGE_READY_POLL_MS)
    }
    return isPageRendered(view)
}

private suspend fun isPageRendered(view: WebView): Boolean = suspendCancellableCoroutine { continuation ->
    try {
        view.evaluateJavascript(PAGE_RENDERED_PROBE) { result ->
            if (continuation.isActive) continuation.resume(result == "true")
        }
    } catch (_: Exception) {
        if (continuation.isActive) continuation.resume(false)
    }
}

// ---- 导航安全网 ----

/** 只放行应用壳/子框架，其余导航阻止并转下载或系统浏览器（见 WebNavPolicy）。 */
private fun handleNavigation(
    context: android.content.Context,
    shell: PairingConfig,
    uri: Uri,
    isForMainFrame: Boolean,
    startDownload: () -> Unit,
): Boolean {
    if (!isForMainFrame) {
        // 子框架放行，避免破坏页面内嵌内容；只拦顶层导航。
        return false
    }
    return when (WebNavPolicy.classify(uri.toString(), shell.baseUrl).action) {
        WebNavAction.ALLOW_SHELL -> false

        WebNavAction.DOWNLOAD -> {
            Log.i(TAG, "blocked navigation ${logUrl(uri)} (resource)")
            startDownload()
            true
        }

        WebNavAction.BLOCK_RESOURCE -> {
            Log.i(TAG, "blocked navigation ${logUrl(uri)} (resource)")
            Toast.makeText(context, R.string.web_nav_blocked, Toast.LENGTH_SHORT).show()
            true
        }

        WebNavAction.EXTERNAL -> {
            Log.i(TAG, "blocked navigation ${logUrl(uri)} (external)")
            openExternal(context, uri)
            true
        }

        WebNavAction.BLOCK_OTHER -> {
            Log.i(TAG, "blocked navigation ${logUrl(uri)} (other)")
            true
        }
    }
}

// ---- 下载 ----

private fun handleWebDownload(
    activity: MainActivity,
    context: android.content.Context,
    webView: WebView,
    url: String,
    contentDisposition: String?,
    mimeType: String?,
) {
    when {
        url.startsWith("http://") || url.startsWith("https://") -> {
            Log.i(TAG, "download listener http url=${url.substringBefore('?')} mime=$mimeType")
            val name = activity.guessWebViewFileName(url, contentDisposition, mimeType)
            activity.startWebViewDownload(url, name, mimeType)
        }

        url.startsWith("data:", ignoreCase = true) -> {
            Log.i(TAG, "download listener data url chars=${url.length}")
            val name = filenameFromContentDisposition(contentDisposition)
            activity.startDataUrlDownload(url, name, mimeType)
        }

        url.startsWith("blob:", ignoreCase = true) -> {
            Log.i(TAG, "download listener blob url=${url.take(80)}")
            startBlobDownload(webView, url, contentDisposition, mimeType)
        }

        else -> {
            Log.w(TAG, "download listener unsupported url=${url.take(40)}")
            Toast.makeText(context, R.string.web_download_unsupported, Toast.LENGTH_SHORT).show()
        }
    }
}

// ---- WebView 配置与 URL ----

private fun WebView.bgColor(dark: Boolean) {
    setBackgroundColor(if (dark) 0xFF0E1116.toInt() else 0xFFFFFFFF.toInt())
}

private fun configureWebView(webView: WebView) {
    WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
    val settings = webView.settings
    settings.javaScriptEnabled = true
    settings.domStorageEnabled = true
    settings.databaseEnabled = true
    settings.mediaPlaybackRequiresUserGesture = false
    settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
    settings.allowFileAccess = false
    settings.allowContentAccess = false
    settings.javaScriptCanOpenWindowsAutomatically = false
    settings.setSupportMultipleWindows(false)
    settings.builtInZoomControls = false
    settings.displayZoomControls = false
    settings.loadWithOverviewMode = true
    settings.useWideViewPort = true
    settings.textZoom = 100
    settings.cacheMode = WebSettings.LOAD_DEFAULT
    settings.userAgentString = settings.userAgentString + " DshRemote/" + BuildConfig.VERSION_NAME
    // 深色：页面用 prefers-color-scheme 自适应
    if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
        runCatching { WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, true) }
    }
    CookieManager.getInstance().setAcceptCookie(true)
    CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
}

/**
 * 首次访问带 token（让网关种 cookie），已有会话 cookie 时直接访问 /m/。
 */
private fun buildLoadUrl(config: PairingConfig): String {
    val cookie = runCatching { CookieManager.getInstance().getCookie(config.baseUrl) }.getOrNull()
    return if (!cookie.isNullOrBlank()) {
        "${config.baseUrl}/m/"
    } else {
        val token = runCatching { URLEncoder.encode(config.token, "UTF-8") }.getOrDefault(config.token)
        "${config.baseUrl}/m/?token=$token"
    }
}

private fun buildWebViewClient(
    onPageStarted: () -> Unit,
    onPageFinished: (WebView?) -> Unit,
    onFailure: (PageFailure) -> Unit,
    onRenderGone: () -> Unit,
    onNavigation: (Uri, Boolean) -> Boolean,
): WebViewClient = object : WebViewClient() {
    override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
        super.onPageStarted(view, url, favicon)
        Log.i(TAG, "page start ${url?.substringBefore('?')}")
        onPageStarted()
    }

    override fun onPageFinished(view: WebView?, url: String?) {
        super.onPageFinished(view, url)
        Log.i(TAG, "page finish ${url?.substringBefore('?')}")
        onPageFinished(view)
    }

    override fun onReceivedError(
        view: WebView?,
        request: WebResourceRequest?,
        error: WebResourceError?,
    ) {
        super.onReceivedError(view, request, error)
        if (request?.isForMainFrame == true) {
            Log.w(
                TAG,
                "page error main=${request.isForMainFrame} code=${error?.errorCode} " +
                    "desc=${error?.description} url=${request.url.toString().substringBefore('?')}",
            )
            onFailure(PageFailure.Network(error?.description?.toString()))
        }
    }

    override fun onReceivedHttpError(
        view: WebView?,
        request: WebResourceRequest?,
        errorResponse: android.webkit.WebResourceResponse?,
    ) {
        super.onReceivedHttpError(view, request, errorResponse)
        if (request?.isForMainFrame == true) {
            val code = errorResponse?.statusCode ?: 0
            Log.w(
                TAG,
                "page http error status=$code url=${request.url.toString().substringBefore('?')}",
            )
            if (code == 401 || code == 403) {
                onFailure(PageFailure.Unauthorized)
            }
        }
    }

    override fun onRenderProcessGone(
        view: WebView?,
        detail: RenderProcessGoneDetail?,
    ): Boolean {
        Log.w(TAG, "render process gone didCrash=${detail?.didCrash()}")
        onRenderGone()
        // 返回 true：崩溃由我们自己处理（隐藏并销毁旧 WebView），避免整个 App 被系统杀掉。
        return true
    }

    override fun shouldOverrideUrlLoading(
        view: WebView?,
        request: WebResourceRequest?,
    ): Boolean {
        val target = request ?: return false
        return onNavigation(target.url, target.isForMainFrame)
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
        val uri = url?.let { runCatching { Uri.parse(it) }.getOrNull() } ?: return false
        return onNavigation(uri, true)
    }
}

/** 日志用 URL：去掉查询串/片段，避免 token 进 logcat；非 http(s) 只记 scheme。 */
private fun logUrl(uri: Uri): String {
    val scheme = uri.scheme?.lowercase() ?: return "?"
    return if (scheme == "http" || scheme == "https") {
        val port = if (uri.port > 0) ":${uri.port}" else ""
        "$scheme://${uri.host}$port${uri.path ?: ""}"
    } else {
        "$scheme:…"
    }
}

/**
 * WebView 内部触发 blob: 下载时，注入脚本用 fetch 读成 data URL，
 * 再经 DshRemote.saveDataUrl 交给原生保存（避免黑屏/静默失败）。
 */
private fun startBlobDownload(
    webView: WebView,
    url: String,
    contentDisposition: String?,
    mime: String?,
) {
    val requestId = "dl_" + System.currentTimeMillis()
    val filename = filenameFromContentDisposition(contentDisposition)
    val script = buildString {
        append("(function(){var req=").append(JSONObject.quote(requestId)).append(';')
        append("var u=").append(JSONObject.quote(url)).append(';')
        append("var n=").append(JSONObject.quote(filename ?: "")).append(';')
        append("var m=").append(JSONObject.quote(mime ?: "")).append(';')
        append("(async function(){try{var r=await fetch(u);var b=await r.blob();")
        append("var fr=new FileReader();")
        append("fr.onload=function(){try{window.DshRemote.saveDataUrl(req,String(fr.result),n,m)}")
        append("catch(e){}};")
        append("fr.readAsDataURL(b);}catch(e){}})();})()")
    }
    webView.evaluateJavascript(script, null)
}

private fun filenameFromContentDisposition(disposition: String?): String? {
    if (disposition.isNullOrBlank()) return null
    val star = Regex("filename\\*\\s*=\\s*UTF-8''([^;\\n]+)", RegexOption.IGNORE_CASE)
        .find(disposition)?.groupValues?.getOrNull(1)
    if (!star.isNullOrBlank()) {
        return runCatching { java.net.URLDecoder.decode(star.trim(), "UTF-8") }.getOrNull()
    }
    return Regex("filename\\s*=\\s*\"?([^\";\\n]+)\"?", RegexOption.IGNORE_CASE)
        .find(disposition)?.groupValues?.getOrNull(1)?.trim()?.takeIf { it.isNotEmpty() }
}

private fun openExternal(context: android.content.Context, uri: Uri) {
    try {
        val intent = Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
    } catch (e: Exception) {
        Log.w(TAG, "open external failed scheme=${uri.scheme} ${e.javaClass.simpleName}")
        Toast.makeText(context, R.string.web_nav_blocked, Toast.LENGTH_SHORT).show()
    }
}
