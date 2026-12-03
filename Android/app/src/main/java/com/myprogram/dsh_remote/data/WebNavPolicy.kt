package com.myprogram.dsh_remote.data

import java.net.URI
import java.net.URLDecoder

/** WebView 顶层导航的处置结果。 */
enum class WebNavAction {
    /** 应用壳页面（/m/、/m、/m/index.html），放行整页加载。 */
    ALLOW_SHELL,

    /** 同源下载类地址（/api/v1/files、/api/v1/attachments），转原生下载。 */
    DOWNLOAD,

    /** 同源但不是应用壳（/m/ 下其它路径、/api/v1/ 其它接口、/dsh-remote/ 等），阻止整页导航。 */
    BLOCK_RESOURCE,

    /** 非同源 http(s) 或 mailto:/tel:/intent:，交给系统处理。 */
    EXTERNAL,

    /** file:、blob:、data: 或无法解析的地址，阻止。 */
    BLOCK_OTHER,
}

data class WebNavDecision(
    val action: WebNavAction,
    val path: String = "",
)

/**
 * WebView 导航安全网（纯 JVM，便于单元测试）。
 *
 * 背景：markdown 里的相对链接（如 `docs/VERIFICATION.md`）会让 WebView 整页导航到
 * `http://网关/m/docs/VERIFICATION.md`；网关 SPA fallback 返回 index.html，导致 App 像
 * 重新启动一样跳回会话列表。这里在 WebViewClient 层拦截所有非应用壳导航：
 * 同源资源阻止、下载类转原生下载、外链交给系统浏览器。
 */
object WebNavPolicy {

    private val SHELL_PATHS = setOf("/m", "/m/", "/m/index.html")

    /** 已知下载入口（PROTOCOL §4/交付物 downloadUrl）。 */
    private val DOWNLOAD_PREFIXES = listOf(
        "/api/v1/files",
        "/api/v1/attachments",
    )

    private val EXTERNAL_SCHEMES = setOf("mailto", "tel", "intent")

    fun classify(rawUrl: String, gatewayBaseUrl: String): WebNavDecision {
        val uri = runCatching { URI(rawUrl.trim()) }.getOrNull()
            ?: return WebNavDecision(WebNavAction.BLOCK_OTHER)
        val scheme = (uri.scheme ?: "").lowercase()
        if (scheme != "http" && scheme != "https") {
            return WebNavDecision(
                if (scheme in EXTERNAL_SCHEMES) WebNavAction.EXTERNAL else WebNavAction.BLOCK_OTHER,
            )
        }
        if (!sameOrigin(uri, gatewayBaseUrl)) {
            return WebNavDecision(WebNavAction.EXTERNAL)
        }
        val path = uri.path.orEmpty()
        if (isShellPath(path)) return WebNavDecision(WebNavAction.ALLOW_SHELL, path)
        if (isDownloadPath(path)) return WebNavDecision(WebNavAction.DOWNLOAD, path)
        return WebNavDecision(WebNavAction.BLOCK_RESOURCE, path)
    }

    /** 是否应用壳路径（只允许这些路径整页加载）。 */
    fun isShellPath(path: String): Boolean {
        if (path.isBlank()) return false
        val normalized = path.removeSuffix("?")
        return normalized in SHELL_PATHS || normalized == "/m/index.htm"
    }

    /** 同源下载类路径。 */
    fun isDownloadPath(path: String): Boolean =
        DOWNLOAD_PREFIXES.any { prefix -> path == prefix || path.startsWith("$prefix/") }

    /** 同源判断：scheme + host（忽略大小写）+ 有效端口 一致。 */
    fun sameOrigin(uri: URI, gatewayBaseUrl: String): Boolean {
        val base = runCatching { URI(gatewayBaseUrl.trim()) }.getOrNull() ?: return false
        val baseScheme = (base.scheme ?: "http").lowercase()
        val scheme = (uri.scheme ?: "").lowercase()
        if (scheme != baseScheme) return false
        val baseHost = base.host?.lowercase() ?: return false
        val host = uri.host?.lowercase() ?: return false
        if (host != baseHost) return false
        return effectivePort(uri) == effectivePort(base)
    }

    /**
     * 从下载 URL 推断建议文件名（可能为 null，交给服务器 Content-Disposition 决定）。
     * 支持 `?name=` / `?filename=` / `?path=` / `?file=` 与常见文件后缀路径。
     */
    fun suggestFilename(rawUrl: String): String? {
        val uri = runCatching { URI(rawUrl.trim()) }.getOrNull() ?: return null
        val params = parseQuery(uri.rawQuery.orEmpty())
        for (key in listOf("filename", "name", "path", "file")) {
            val value = params[key]?.firstOrNull()?.trim().orEmpty()
            if (value.isEmpty()) continue
            val base = value.substringAfterLast('/').substringAfterLast('\\').trim()
            if (base.contains('.') && base.length <= 120) return sanitizeFilename(base)
        }
        val last = (uri.path.orEmpty()).substringAfterLast('/')
        if (last.contains('.') && last.length <= 120) return sanitizeFilename(last)
        return null
    }

    fun sanitizeFilename(raw: String): String {
        var name = raw.trim()
            .replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_")
            .trim('.', ' ')
        if (name.isEmpty() || name.trim('.', '_', ' ').isEmpty()) name = "download"
        if (name.length > 120) {
            val ext = name.substringAfterLast('.', "")
            name = if (ext.isEmpty() || ext.length > 8) {
                name.take(120)
            } else {
                name.take(120 - ext.length - 1) + "." + ext
            }
        }
        return name
    }

    private fun effectivePort(uri: URI): Int = when {
        uri.port > 0 -> uri.port
        uri.scheme.equals("https", ignoreCase = true) -> 443
        else -> 80
    }

    private fun parseQuery(rawQuery: String): Map<String, List<String>> {
        if (rawQuery.isEmpty()) return emptyMap()
        val result = LinkedHashMap<String, MutableList<String>>()
        for (part in rawQuery.split('&')) {
            if (part.isEmpty()) continue
            val index = part.indexOf('=')
            val key = decode(if (index >= 0) part.substring(0, index) else part)
            val value = decode(if (index >= 0) part.substring(index + 1) else "")
            result.getOrPut(key) { mutableListOf() }.add(value)
        }
        return result
    }

    private fun decode(value: String): String = try {
        URLDecoder.decode(value, "UTF-8")
    } catch (_: Exception) {
        value
    }
}
