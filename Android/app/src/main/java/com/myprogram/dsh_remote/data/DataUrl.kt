package com.myprogram.dsh_remote.data

import java.net.URLDecoder
import java.util.Base64

/** data: URL 的解析结果。 */
data class ParsedDataUrl(
    val bytes: ByteArray,
    val mime: String?,
)

/**
 * `data:[<mediatype>][;base64],<data>` 解析（纯 JVM，便于单元测试）。
 * 用于 WebView 内部触发的 blob/data 下载兜底保存。
 */
object DataUrl {

    /** 上限与上传限制同量级，避免把超大内容读进内存。 */
    const val MAX_BYTES = 40 * 1024 * 1024

    fun parse(raw: String): ParsedDataUrl? {
        val text = raw.trim()
        if (!text.startsWith("data:", ignoreCase = true)) return null
        val comma = text.indexOf(',')
        if (comma < 0) return null
        val meta = text.substring("data:".length, comma)
        val payload = text.substring(comma + 1)
        val parts = meta.split(';').map { it.trim() }.filter { it.isNotEmpty() }
        val isBase64 = parts.any { it.equals("base64", ignoreCase = true) }
        val mime = parts.firstOrNull { it.contains('/') }?.takeIf { it.length <= 120 }
        val bytes = try {
            if (isBase64) {
                Base64.getMimeDecoder().decode(payload)
            } else {
                // data URL 的百分号编码里 '+' 是字面量，先保护再解码
                URLDecoder.decode(payload.replace("+", "%2B"), "UTF-8").toByteArray(Charsets.UTF_8)
            }
        } catch (_: Exception) {
            return null
        }
        if (bytes.isEmpty() || bytes.size > MAX_BYTES) return null
        return ParsedDataUrl(bytes = bytes, mime = mime)
    }
}
