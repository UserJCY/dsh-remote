package com.myprogram.dsh_remote.bridge

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Toast
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject

/**
 * window.DshRemote 原生桥（docs/ANDROID-BRIDGE.md v1）。
 *
 * 注意：
 * - 这里的方法都在 WebView 的 JS 桥线程被调用，必须切主线程再做 UI/Activity 操作；
 * - 事件一律通过 `window.DshRemoteNative.emit(type, payloadJson)` 发送，页面未定义时忽略；
 * - payload 用 JSONObject 序列化，不手拼 JSON。
 */
private const val TAG = "DshRemoteBridge"

class DshRemoteBridge(
    private val appContext: Context,
    private val host: BridgeHost,
) {

    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var webView: WebView? = null

    /** Web UI 每次加载完成后由外壳重新挂载 WebView。 */
    fun attach(view: WebView) {
        webView = view
    }

    fun detach(view: WebView) {
        if (webView === view) webView = null
    }

    // ---- 同步方法（ANDROID-BRIDGE.md §2） ----

    @JavascriptInterface
    fun getEnvironment(): String = host.environmentJson().toString()

    @JavascriptInterface
    fun getPairing(): String = host.pairingJson()?.toString().orEmpty()

    @JavascriptInterface
    fun isNotificationWatchRunning(): String = host.isWatchRunning().toString()

    // ---- 异步方法（ANDROID-BRIDGE.md §3） ----

    @JavascriptInterface
    fun scanPairing(requestId: String?) {
        val id = requestId.orEmpty()
        Log.i(TAG, "scanPairing requestId=$id")
        mainHandler.post { host.onBridgeScanPairing(id) }
    }

    @JavascriptInterface
    fun pickAndUpload(requestId: String?, optionsJson: String?) {
        val id = requestId.orEmpty()
        val options = parseOptions(optionsJson)
        // 不打印原始 options：其中含 token。只记录非敏感字段。
        Log.i(
            TAG,
            "pickAndUpload requestId=$id kind=${options.optString("kind")} " +
                "source=${options.optString("source")} multiple=${options.optBoolean("multiple")} " +
                "maxCount=${options.optInt("maxCount")} baseUrl=${options.optString("baseUrl")}",
        )
        mainHandler.post { host.onBridgePickAndUpload(id, options) }
    }

    @JavascriptInterface
    fun download(requestId: String?, optionsJson: String?) {
        val id = requestId.orEmpty()
        val options = parseOptions(optionsJson)
        // 下载 url 里可能带 token 查询参数：日志只保留协议+主机+路径。
        val url = options.optString("url")
        Log.i(
            TAG,
            "download requestId=$id url=${url.substringBefore('?')} filename=${options.optString("filename")}",
        )
        mainHandler.post { host.onBridgeDownload(id, options) }
    }

    /** 内部扩展：应用内 PDF 预览（非 v1 必需，事件 type=renderPdf）。 */
    @JavascriptInterface
    fun renderPdf(requestId: String?, optionsJson: String?) {
        val id = requestId.orEmpty()
        val options = parseOptions(optionsJson)
        val url = options.optString("url")
        Log.i(
            TAG,
            "renderPdf requestId=$id url=${url.substringBefore('?')} " +
                "name=${options.optString("name")} maxPages=${options.optInt("maxPages")}",
        )
        mainHandler.post { host.onBridgeRenderPdf(id, options) }
    }

    /** 内部扩展：用其他应用打开文件（非 v1 必需，事件 type=openFile）。 */
    @JavascriptInterface
    fun openFile(requestId: String?, optionsJson: String?) {
        val id = requestId.orEmpty()
        val options = parseOptions(optionsJson)
        val url = options.optString("url")
        Log.i(
            TAG,
            "openFile requestId=$id url=${url.substringBefore('?')} " +
                "name=${options.optString("name")} mime=${options.optString("mime")}",
        )
        mainHandler.post { host.onBridgeOpenFile(id, options) }
    }

    @JavascriptInterface
    fun startNotificationWatch(requestId: String?) {
        val id = requestId.orEmpty()
        Log.i(TAG, "startNotificationWatch requestId=$id")
        mainHandler.post { host.onBridgeSetNotificationWatch(true, id) }
    }

    @JavascriptInterface
    fun stopNotificationWatch(requestId: String?) {
        val id = requestId.orEmpty()
        Log.i(TAG, "stopNotificationWatch requestId=$id")
        mainHandler.post { host.onBridgeSetNotificationWatch(false, id) }
    }

    // ---- 可选方法（ANDROID-BRIDGE.md §3.6） ----

    /**
     * 外壳内部方法（非 v1 契约，页面通常不直接调用）：
     * WebView 内部触发 blob 下载时，由外壳注入的脚本把 blob 读成 data URL 后交给原生保存。
     */
    @JavascriptInterface
    fun saveDataUrl(requestId: String?, dataUrl: String?, filename: String?, mime: String?) {
        val id = requestId.orEmpty()
        val raw = dataUrl.orEmpty()
        val name = filename?.trim()?.takeIf { it.isNotEmpty() }
        val mimeType = mime?.trim()?.takeIf { it.isNotEmpty() }
        Log.i(TAG, "saveDataUrl requestId=$id name=$name mime=$mimeType chars=${raw.length}")
        if (raw.length < 8) return
        mainHandler.post { host.onBridgeSaveDataUrl(id, raw, name, mimeType) }
    }

    @JavascriptInterface
    fun openPairing(requestId: String?) {
        val id = requestId.orEmpty()
        Log.i(TAG, "openPairing requestId=$id")
        mainHandler.post { host.onBridgeOpenPairing(id) }
    }

    @JavascriptInterface
    fun openUrl(requestId: String?, optionsJson: String?) {
        val id = requestId.orEmpty()
        val url = parseOptions(optionsJson).optString(BridgeContract.Options.URL).trim()
        mainHandler.post {
            if (url.isEmpty() || !(url.startsWith("http://") || url.startsWith("https://"))) {
                emitResult(
                    type = BridgeContract.Events.OPEN_URL,
                    requestId = id,
                    ok = false,
                    phase = BridgeContract.Phases.ERROR,
                    error = BridgeContract.Errors.INVALID_REQUEST,
                )
                return@post
            }
            try {
                appContext.startActivity(
                    Intent(Intent.ACTION_VIEW, Uri.parse(url))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
                emitResult(
                    type = BridgeContract.Events.OPEN_URL,
                    requestId = id,
                    ok = true,
                    phase = BridgeContract.Phases.DONE,
                )
            } catch (e: Exception) {
                emitResult(
                    type = BridgeContract.Events.OPEN_URL,
                    requestId = id,
                    ok = false,
                    phase = BridgeContract.Phases.ERROR,
                    error = BridgeContract.Errors.INVALID_REQUEST,
                    message = e.message,
                )
            }
        }
    }

    @JavascriptInterface
    fun toast(requestId: String?, optionsJson: String?) {
        val id = requestId.orEmpty()
        val text = parseOptions(optionsJson).optString(BridgeContract.Options.TEXT).ifBlank { return }
        mainHandler.post {
            Toast.makeText(appContext, text, Toast.LENGTH_SHORT).show()
            emitResult(
                type = BridgeContract.Events.TOAST,
                requestId = id,
                ok = true,
                phase = BridgeContract.Phases.DONE,
            )
        }
    }

    // ---- 事件发送 ----

    /**
     * 发送事件到页面。页面未定义 window.DshRemoteNative 时静默忽略（ANDROID-BRIDGE.md §1）。
     */
    fun emit(type: String, payload: JSONObject) {
        val view = webView ?: return
        val callback = BridgeContract.JS_CALLBACK
        val script = "try{if(window.$callback&&typeof window.$callback.emit==='function')" +
            "{window.$callback.emit(${JSONObject.quote(type)},${JSONObject.quote(payload.toString())});}}catch(e){}"
        mainHandler.post {
            if (webView === view) view.evaluateJavascript(script, null)
        }
    }

    /** 统一回调载荷：{requestId, ok, phase?, error?, message?, ...extra}。 */
    fun emitResult(
        type: String,
        requestId: String,
        ok: Boolean,
        phase: String? = null,
        error: String? = null,
        message: String? = null,
        extra: JSONObject? = null,
    ) {
        val payload = JSONObject()
        payload.put("requestId", requestId)
        payload.put("ok", ok)
        if (phase != null) payload.put("phase", phase)
        if (error != null) payload.put("error", error)
        if (!message.isNullOrBlank()) payload.put("message", message)
        if (extra != null) {
            val keys = extra.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                payload.put(key, extra.get(key))
            }
        }
        emit(type, payload)
    }

    /** 非请求事件（openSession / notice）。 */
    fun emitEvent(type: String, payload: JSONObject) = emit(type, payload)

    private fun parseOptions(json: String?): JSONObject {
        if (json.isNullOrBlank()) return JSONObject()
        return try {
            JSONObject(json)
        } catch (_: Exception) {
            JSONObject()
        }
    }
}
