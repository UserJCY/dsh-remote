package com.myprogram.dsh_remote.data

import java.net.URI
import java.net.URLDecoder

/** 配对二维码的解析结果（见 docs/PROTOCOL.md §1.1）。 */
data class PairPayload(
    /** 首选地址（二维码里的 `u`，兼容 `url`） */
    val baseUrl: String,
    val token: String,
    val hostName: String?,
    /** 候选地址（`urls`，含首选，去重且首选在最前） */
    val candidateUrls: List<String>,
    val raw: String,
)

/**
 * 解析与规范化配对输入（纯 JVM 实现，便于单元测试）。
 *
 * 支持的格式：
 * - 二维码文本：`dshremote://pair?v=1&u=<baseUrl>&t=<token>&n=<电脑名>[&urls=<候选地址>]`
 *   - `urls` 支持逗号分隔、重复参数、或 JSON 数组样式的字符串；
 * - 合法网关地址：`http://192.168.1.5:8765`、`192.168.1.5:8765`（自动补 http://）；
 * - 手动输入多个地址时用逗号/空白分隔，按顺序作为候选。
 */
object PairingParser {

    private const val SCHEME = "dshremote"
    private const val HOST_PAIR = "pair"

    /** 规范化单个网关地址；非法返回 null。 */
    fun normalizeBaseUrl(raw: String): String? {
        var text = raw.trim()
        if (text.isEmpty()) return null
        val schemeMatch = Regex("^([a-zA-Z][a-zA-Z0-9+.-]*)://").find(text)
        if (schemeMatch != null) {
            val scheme = schemeMatch.groupValues[1].lowercase()
            if (scheme != "http" && scheme != "https") return null
        } else {
            text = "http://$text"
        }
        return try {
            val uri = URI(text)
            val host = uri.host
            if (host.isNullOrBlank()) return null
            val scheme = (uri.scheme ?: "http").lowercase()
            if (scheme != "http" && scheme != "https") return null
            val port = if (uri.port > 0) ":${uri.port}" else ""
            val path = (uri.path ?: "").trimEnd('/')
            "$scheme://$host$port$path"
        } catch (_: Exception) {
            null
        }
    }

    /**
     * 规范化候选地址列表：首选在前，去重、过滤非法项。
     *
     * 首选（用户输入/扫码首选）允许用逗号/空白分隔多个地址；
     * 候选字段里的单个地址不按空格拆分，避免把 `bad host` 误拆成两个合法地址。
     */
    fun normalizeCandidates(primary: String?, candidates: List<String>): List<String> {
        val result = LinkedHashSet<String>()
        if (primary != null) {
            for (part in splitAddresses(primary)) {
                normalizeBaseUrl(part)?.let { result.add(it) }
            }
        }
        for (raw in candidates) {
            for (part in splitCandidateEntry(raw)) {
                normalizeBaseUrl(part)?.let { result.add(it) }
            }
        }
        return result.toList()
    }

    private fun splitCandidateEntry(raw: String): List<String> =
        raw.split(',', ';', '\n', '\r', '\t')
            .map { it.trim() }
            .filter { it.isNotEmpty() }

    /** 解析 `dshremote://pair?...` 配对链接；不是配对链接返回 null。 */
    fun parsePairLink(raw: String): PairPayload? {
        val text = raw.trim()
        if (!text.startsWith("$SCHEME://", ignoreCase = true)) return null
        return try {
            val uri = URI(text)
            if (!uri.host.equals(HOST_PAIR, ignoreCase = true)) return null
            val params = parseQuery(uri.rawQuery ?: return null)
            val version = params["v"]?.firstOrNull()?.toIntOrNull() ?: 1
            if (version != 1) return null
            val candidateUrls = mutableListOf<String>()
            for (rawUrls in params["urls"].orEmpty()) {
                for (part in splitUrlsValue(rawUrls)) {
                    normalizeBaseUrl(part)?.let { url ->
                        if (!candidateUrls.contains(url)) candidateUrls.add(url)
                    }
                }
            }
            val preferred = (params["u"]?.firstOrNull() ?: params["url"]?.firstOrNull())
                ?.let { normalizeBaseUrl(it) }
                ?: candidateUrls.firstOrNull()
                ?: return null
            val token = params["t"]?.firstOrNull()?.trim().orEmpty()
            if (token.isEmpty()) return null
            val hostName = params["n"]?.firstOrNull()?.trim()?.ifEmpty { null }
            val ordered = linkedSetOf(preferred)
            candidateUrls.forEach { ordered.add(it) }
            PairPayload(
                baseUrl = preferred,
                token = token,
                hostName = hostName,
                candidateUrls = ordered.toList(),
                raw = text,
            )
        } catch (_: Exception) {
            null
        }
    }

    /** 地址是否形似合法的局域网网关。 */
    fun looksLikeBaseUrl(raw: String): Boolean = normalizeBaseUrl(raw) != null

    /**
     * 把一段文本拆成多个地址：支持逗号、分号、空白、换行分隔。
     */
    fun splitAddresses(raw: String): List<String> =
        raw.split(',', ';', '\n', '\r', '\t', ' ')
            .map { it.trim() }
            .filter { it.isNotEmpty() }

    private fun parseQuery(rawQuery: String): Map<String, List<String>> {
        val params = LinkedHashMap<String, MutableList<String>>()
        for (part in rawQuery.split('&')) {
            if (part.isEmpty()) continue
            val index = part.indexOf('=')
            val key = decode(if (index >= 0) part.substring(0, index) else part)
            val value = decode(if (index >= 0) part.substring(index + 1) else "")
            params.getOrPut(key) { mutableListOf() }.add(value)
        }
        return params
    }

    private fun splitUrlsValue(raw: String): List<String> {
        val text = raw.trim()
        if (text.isEmpty()) return emptyList()
        // 面板可能把 urls 序列化成 JSON 数组字符串：["http://a","http://b"]
        if (text.startsWith("[")) {
            val urls = Regex("https?://[^\"'\\s,\\[\\]\\\\]+")
                .findAll(text)
                .map { it.value }
                .toList()
            if (urls.isNotEmpty()) return urls
        }
        return splitAddresses(text)
    }

    private fun decode(value: String): String = try {
        URLDecoder.decode(value, "UTF-8")
    } catch (_: Exception) {
        value
    }
}
