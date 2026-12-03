package com.myprogram.dsh_remote.data

import org.json.JSONArray
import org.json.JSONObject

/**
 * 一台已配对（或最近使用过）的电脑。
 *
 * @param baseUrl 网关首选地址，形如 `http://192.168.1.5:8765`，不带尾部斜杠
 * @param token   配对令牌，仅保存在本机 DataStore，不写日志、不进备份
 * @param deviceId 本机设备 id（安装时生成，用于桌面面板展示设备）
 * @param deviceName 本机设备名（用于桌面面板设备列表）
 * @param candidateUrls 同一网关的其他候选地址（双频段/多网卡时备用），不含 [baseUrl]
 */
data class PairingConfig(
    val baseUrl: String,
    val token: String,
    val deviceId: String,
    val deviceName: String,
    val hostName: String? = null,
    val candidateUrls: List<String> = emptyList(),
    val lastUsedAt: Long = System.currentTimeMillis(),
) {
    /** 首选地址在前、其余候选地址在后（去重）。 */
    fun orderedUrls(): List<String> =
        buildList {
            add(baseUrl)
            for (url in candidateUrls) {
                if (url.isNotBlank() && url != baseUrl && !contains(url)) add(url)
            }
        }

    fun toJson(): JSONObject = JSONObject().apply {
        put("baseUrl", baseUrl)
        put("token", token)
        put("deviceId", deviceId)
        put("deviceName", deviceName)
        put("hostName", hostName ?: "")
        put("candidateUrls", JSONArray(candidateUrls))
        put("lastUsedAt", lastUsedAt)
    }

    /** 不包含令牌的展示用地址。 */
    val displayAddress: String
        get() = baseUrl.removePrefix("http://").removePrefix("https://")

    companion object {
        fun fromJson(raw: String): PairingConfig? = try {
            fromJson(JSONObject(raw))
        } catch (_: Exception) {
            null
        }

        fun fromJson(obj: JSONObject): PairingConfig? {
            val baseUrl = obj.optString("baseUrl").trim()
            val token = obj.optString("token").trim()
            if (baseUrl.isEmpty() || token.isEmpty()) return null
            return PairingConfig(
                baseUrl = baseUrl,
                token = token,
                deviceId = obj.optString("deviceId"),
                deviceName = obj.optString("deviceName"),
                hostName = obj.optString("hostName").ifEmpty { null },
                candidateUrls = readCandidates(obj),
                lastUsedAt = obj.optLong("lastUsedAt", 0L),
            )
        }

        private fun readCandidates(obj: JSONObject): List<String> {
            // 兼容旧数据（没有该字段）与两种写法：JSON 数组 / 逗号分隔字符串
            val array = obj.optJSONArray("candidateUrls")
            val values = buildList {
                if (array != null) {
                    for (i in 0 until array.length()) {
                        array.optString(i).trim().takeIf { it.isNotEmpty() }?.let { add(it) }
                    }
                } else {
                    val raw = obj.optString("candidateUrls").trim()
                    if (raw.isNotEmpty()) {
                        addAll(raw.split(',', '\n', ' ', '\t').map { it.trim() }.filter { it.isNotEmpty() })
                    }
                }
            }
            return values.distinct()
        }
    }
}
