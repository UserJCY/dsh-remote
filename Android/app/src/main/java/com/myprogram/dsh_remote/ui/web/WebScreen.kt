package com.myprogram.dsh_remote.ui.web

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.util.Log
import android.webkit.CookieManager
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
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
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
import com.myprogram.dsh_remote.data.PairingConfig
import com.myprogram.dsh_remote.data.WebNavAction
import com.myprogram.dsh_remote.data.WebNavPolicy
import java.net.URLEncoder
import org.json.JSONObject

/** WebView 主界面加载失败类型。 */
private sealed interface LoadFailure {
    data class Network(val message: String?) : LoadFailure
    data object Unauthorized : LoadFailure
}

private const val TAG = "DshRemoteWeb"

private data class WebContextMenu(val url: String, val isImage: Boolean)

/**
 * 全屏 WebView 外壳：加载网关提供的移动 Web UI（/m/），
 * 原生只提供系统能力与返回键，不加顶部原生栏（docs/ANDROID-BRIDGE.md §5）。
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

    var webView by remember { mutableStateOf<WebView?>(null) }
    var pageReady by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var loadFailure by remember { mutableStateOf<LoadFailure?>(null) }
    var contextMenu by remember { mutableStateOf<WebContextMenu?>(null) }

    // 首次/重新配对：先带 token 加载 /m/?token=… 让网关种 cookie，之后 reload 用 /m/
    LaunchedEffect(config.baseUrl, config.token) {
        pageReady = false
        loading = true
        loadFailure = null
        webView?.loadUrl(buildLoadUrl(config))
    }
    // 通知点击深链：优先发 openSession 事件；Web UI 未提供回调时退化为 #/session/<id> 路由
    LaunchedEffect(pendingOpenSessionId, pageReady) {
        val sessionId = pendingOpenSessionId
        if (!sessionId.isNullOrBlank() && pageReady) {
            val view = webView
            if (view != null) {
                view.evaluateJavascript("typeof window.DshRemoteNative !== 'undefined'") { result ->
                    if (result == "true") {
                        bridge.emitEvent("openSession", JSONObject().put("sessionId", sessionId))
                    } else {
                        runCatching {
                            view.loadUrl("${config.baseUrl}/m/#/session/$sessionId")
                        }
                    }
                }
            }
            onOpenSessionConsumed()
        }
    }

    // 进入 Web 页后申请通知权限并恢复后台通知
    LaunchedEffect(config.baseUrl) {
        activity.requestNotificationsPermissionIfNeeded()
    }

    // 深色适配：WebView 背景 + prefers-color-scheme
    LaunchedEffect(dark) {
        webView?.setBackgroundColor(if (dark) 0xFF0E1116.toInt() else 0xFFFFFFFF.toInt())
    }

    BackHandler {
        val view = webView
        if (view != null && view.canGoBack()) {
            view.goBack()
        } else {
            activity.finish()
        }
    }

    // 导航安全网：只放行应用壳/子框架，其余导航阻止并转下载或系统浏览器（见 WebNavPolicy）。
    val handleNavigation: (Uri, Boolean) -> Boolean = { uri, isForMainFrame ->
        if (!isForMainFrame) {
            // 子框架放行，避免破坏页面内嵌内容；只拦顶层导航。
            false
        } else {
            when (WebNavPolicy.classify(uri.toString(), config.baseUrl).action) {
                WebNavAction.ALLOW_SHELL -> false

                WebNavAction.DOWNLOAD -> {
                    Log.i(TAG, "blocked navigation ${logUrl(uri)} (resource)")
                    val name = WebNavPolicy.suggestFilename(uri.toString())
                    val mime = name?.let { FileDownloader.guessMime(it) }
                    activity.startWebViewDownload(uri.toString(), name, mime)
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
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    bgColor(dark)
                    configureWebView(this)
                    webViewClient = buildWebViewClient(
                        onPageStarted = {
                            loading = true
                            pageReady = false
                        },
                        onPageFinished = {
                            loading = false
                            pageReady = true
                        },
                        onFailure = { failure -> loadFailure = failure },
                        onNavigation = { uri, isForMainFrame ->
                            handleNavigation(uri, isForMainFrame)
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
                        when {
                            url.startsWith("http://") || url.startsWith("https://") -> {
                                Log.i(
                                    TAG,
                                    "download listener http url=${url.substringBefore('?')} mime=$mimeType",
                                )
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
                                startBlobDownload(this, url, contentDisposition, mimeType)
                            }

                            else -> {
                                Log.w(TAG, "download listener unsupported url=${url.take(40)}")
                                Toast.makeText(
                                    context,
                                    R.string.web_download_unsupported,
                                    Toast.LENGTH_SHORT,
                                ).show()
                            }
                        }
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
                    val target = buildLoadUrl(config)
                    Log.i(
                        TAG,
                        "load ${config.baseUrl}/m/ (tokenQuery=${target.contains("token=")}) " +
                            "cookie=${!CookieManager.getInstance().getCookie(config.baseUrl).isNullOrBlank()}",
                    )
                    loadUrl(target)
                }.also { webView = it }
            },
            update = { view -> webView = view },
        )

        if (loading) {
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth().align(Alignment.TopCenter))
        }

        loadFailure?.let { failure ->
            LoadFailureOverlay(
                failure = failure,
                onRetry = {
                    loadFailure = null
                    loading = true
                    webView?.loadUrl(buildLoadUrl(config))
                },
                onRepair = onRepair,
            )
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

    DisposableEffect(Unit) {
        onDispose {
            val view = webView
            if (view != null) {
                bridge.detach(view)
                runCatching {
                    view.stopLoading()
                    view.loadUrl("about:blank")
                    view.destroy()
                }
            }
            webView = null
        }
    }
}

@Composable
private fun LoadFailureOverlay(
    failure: LoadFailure,
    onRetry: () -> Unit,
    onRepair: () -> Unit,
) {
    val title = when (failure) {
        is LoadFailure.Network -> R.string.web_error_title
        LoadFailure.Unauthorized -> R.string.web_unauthorized_title
    }
    val body = when (failure) {
        is LoadFailure.Network -> R.string.web_error_text
        LoadFailure.Unauthorized -> R.string.web_unauthorized_text
    }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(28.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = stringResource(title),
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(10.dp))
        Text(
            text = stringResource(body),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        (failure as? LoadFailure.Network)?.message?.takeIf { it.isNotBlank() }?.let {
            Spacer(Modifier.height(8.dp))
            Text(
                text = it,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
        }
        Spacer(Modifier.height(22.dp))
        Button(onClick = onRetry) {
            Text(stringResource(R.string.web_retry))
        }
        Spacer(Modifier.height(8.dp))
        OutlinedButton(onClick = onRepair) {
            Text(stringResource(R.string.web_repair))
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
    onPageFinished: () -> Unit,
    onFailure: (LoadFailure) -> Unit,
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
        onPageFinished()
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
            onFailure(LoadFailure.Network(error?.description?.toString()))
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
                onFailure(LoadFailure.Unauthorized)
            }
        }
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
