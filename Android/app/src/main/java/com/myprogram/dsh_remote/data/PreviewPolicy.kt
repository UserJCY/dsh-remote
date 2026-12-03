package com.myprogram.dsh_remote.data

import java.net.URI

/**
 * 应用内文件预览的纯 JVM 策略（便于单元测试）：
 * 网关同源校验、文件名 sanitize、PDF 魔数检测、大小/页数上限、MIME 推断。
 */
object PreviewPolicy {

    /** 预览/打开单个文件的大小上限（40MB）。 */
    const val MAX_BYTES = 40L * 1024 * 1024

    const val DEFAULT_MAX_PAGES = 20
    const val MAX_PAGES_LIMIT = 60

    /** 渲染宽度上限（像素）：屏幕宽*2 但不超过 1600。 */
    const val MAX_RENDER_WIDTH = 1600

    /** 只允许与当前配对网关同源的 http(s) 下载地址（可带 token 查询参数）。 */
    fun isAllowedUrl(raw: String, gatewayBaseUrl: String): Boolean {
        val text = raw.trim()
        if (text.isEmpty()) return false
        val uri = runCatching { URI(text) }.getOrNull() ?: return false
        val scheme = (uri.scheme ?: "").lowercase()
        if (scheme != "http" && scheme != "https") return false
        return WebNavPolicy.sameOrigin(uri, gatewayBaseUrl)
    }

    /** 取文件名最后一段并 sanitize，防路径穿越。 */
    fun sanitizeFileName(raw: String?, fallback: String = "file"): String {
        val base = raw.orEmpty().trim()
            .substringAfterLast('/')
            .substringAfterLast('\\')
        if (base.isBlank()) return WebNavPolicy.sanitizeFilename(fallback)
        return WebNavPolicy.sanitizeFilename(base)
    }

    /** 是否包含 `%PDF-` 魔数（允许前面有 BOM/空白，扫描前 1024 字节）。 */
    fun hasPdfMagic(bytes: ByteArray): Boolean {
        val pattern = "%PDF-".toByteArray(Charsets.US_ASCII)
        if (bytes.size < pattern.size) return false
        val limit = minOf(bytes.size, 1024) - pattern.size
        for (start in 0..limit) {
            var matched = true
            for (offset in pattern.indices) {
                if (bytes[start + offset] != pattern[offset]) {
                    matched = false
                    break
                }
            }
            if (matched) return true
        }
        return false
    }

    fun clampMaxPages(value: Int): Int = value.coerceIn(1, MAX_PAGES_LIMIT)

    /** 渲染目标宽度：屏幕宽*2，最高 1600px。 */
    fun targetRenderWidth(screenWidthPx: Int): Int {
        val doubled = if (screenWidthPx > 0) screenWidthPx * 2 else MAX_RENDER_WIDTH
        return doubled.coerceIn(320, MAX_RENDER_WIDTH)
    }

    /** 按文件名后缀推断 MIME（与网关常见下载一致；未知回退 octet-stream）。 */
    fun guessMime(fileName: String?, mimeHint: String?): String {
        val hint = mimeHint?.trim().orEmpty()
        if (hint.isNotEmpty()) return hint
        return when (fileName.orEmpty().substringAfterLast('.', "").lowercase()) {
            "pdf" -> "application/pdf"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "txt", "log" -> "text/plain"
            "md" -> "text/markdown"
            "json" -> "application/json"
            "doc" -> "application/msword"
            "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            "xls" -> "application/vnd.ms-excel"
            "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            "ppt" -> "application/vnd.ms-powerpoint"
            "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            "zip" -> "application/zip"
            "apk" -> "application/vnd.android.package-archive"
            "mp4" -> "video/mp4"
            "mp3" -> "audio/mpeg"
            else -> "application/octet-stream"
        }
    }
}
