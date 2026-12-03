package com.myprogram.dsh_remote.bridge

/**
 * 原生侧能力出口，由 MainActivity 实现。
 *
 * [DshRemoteBridge] 只做「解析参数 / 切主线程 / 序列化事件」，
 * 真正的 Activity、扫码、文件选择、下载、前台服务逻辑都在宿主里。
 */
interface BridgeHost {

    /** getEnvironment() 的完整 JSON（见 ANDROID-BRIDGE.md §2）。 */
    fun environmentJson(): org.json.JSONObject

    /** getPairing() 的 JSON；未配对返回 null（桥返回空字符串）。 */
    fun pairingJson(): org.json.JSONObject?

    /** 前台通知服务是否在运行。 */
    fun isWatchRunning(): Boolean

    fun onBridgeScanPairing(requestId: String)

    fun onBridgePickAndUpload(requestId: String, options: org.json.JSONObject)

    fun onBridgeDownload(requestId: String, options: org.json.JSONObject)

    fun onBridgeSetNotificationWatch(enabled: Boolean, requestId: String)

    fun onBridgeOpenPairing(requestId: String)

    /** 应用内 PDF 预览（内部扩展方法，非 v1 契约）：渲染 JPEG data URL 列表。 */
    fun onBridgeRenderPdf(requestId: String, options: org.json.JSONObject)

    /** 用其他应用打开文件（内部扩展方法）：下载到预览缓存 + FileProvider + ACTION_VIEW。 */
    fun onBridgeOpenFile(requestId: String, options: org.json.JSONObject)

    /**
     * WebView 内部 blob/data 下载兜底（外壳注入脚本调用，非 ANDROID-BRIDGE.md v1 契约）：
     * 页面把 blob 读成 data URL 后交给原生保存。
     */
    fun onBridgeSaveDataUrl(requestId: String, dataUrl: String, filename: String?, mime: String?)

    /** 下载/上传等需要当前配对时使用；未配对返回 null。 */
    fun currentPairing(): com.myprogram.dsh_remote.data.PairingConfig?
}
