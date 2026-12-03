package com.myprogram.dsh_remote.bridge

/**
 * Android 原生桥契约常量（唯一依据：docs/ANDROID-BRIDGE.md v1）。
 *
 * 任何字段/事件名改动都必须先改文档，再改这里。
 */
object BridgeContract {

    const val VERSION = 1

    /** window.DshRemote：原生注入的 JS 接口对象名 */
    const val JS_INTERFACE = "DshRemote"

    /** window.DshRemoteNative：Web UI 启动时定义的事件接收对象名 */
    const val JS_CALLBACK = "DshRemoteNative"

    object Events {
        const val SCAN_PAIRING = "scanPairing"
        const val PICK_AND_UPLOAD = "pickAndUpload"
        const val DOWNLOAD = "download"
        const val START_NOTIFICATION_WATCH = "startNotificationWatch"
        const val STOP_NOTIFICATION_WATCH = "stopNotificationWatch"
        const val OPEN_URL = "openUrl"
        const val TOAST = "toast"
        const val OPEN_PAIRING = "openPairing"

        /** 应用内文件预览（内部扩展方法，非 v1 必需）。 */
        const val RENDER_PDF = "renderPdf"
        const val OPEN_FILE = "openFile"

        /** 非请求事件：通知点击深链 */
        const val OPEN_SESSION = "openSession"

        /** 非请求事件：原生侧提示（令牌失效等） */
        const val NOTICE = "notice"
    }

    object Phases {
        const val PICKED = "picked"
        const val UPLOAD = "upload"
        const val START = "start"
        const val PROGRESS = "progress"
        const val DONE = "done"
        const val ERROR = "error"
    }

    object Errors {
        const val CANCELLED = "cancelled"
        const val CAMERA_UNAVAILABLE = "camera_unavailable"
        const val INVALID_CODE = "invalid_code"
        const val CONNECT_FAILED = "connect_failed"
        const val PERMISSION_DENIED = "permission_denied"
        const val TOO_LARGE = "too_large"
        const val UPLOAD_FAILED = "upload_failed"
        const val NOT_PAIRED = "not_paired"
        const val NETWORK = "network"
        const val INVALID_REQUEST = "invalid_request"

        /** 文件预览/打开相关错误。 */
        const val DOWNLOAD_FAILED = "download_failed"
        const val RENDER_FAILED = "render_failed"
        const val NO_HANDLER = "no_handler"
    }

    object Options {
        const val BASE_URL = "baseUrl"
        const val TOKEN = "token"
        const val KIND = "kind"
        const val SOURCE = "source"
        const val MULTIPLE = "multiple"
        const val MAX_COUNT = "maxCount"
        const val ACCEPT = "accept"
        const val MAX_BYTES = "maxBytes"
        const val URL = "url"
        const val FILENAME = "filename"
        const val MIME = "mime"
        const val TEXT = "text"

        /** 预览方法参数。 */
        const val NAME = "name"
        const val MAX_PAGES = "maxPages"
    }

    object Kind {
        const val IMAGE = "image"
        const val FILE = "file"
        const val AUTO = "auto"
    }

    object Source {
        const val CAMERA = "camera"
        const val GALLERY = "gallery"
        const val ANY = "any"
        const val FILES = "files"
    }
}
