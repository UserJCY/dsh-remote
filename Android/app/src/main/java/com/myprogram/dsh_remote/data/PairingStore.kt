package com.myprogram.dsh_remote.data

import android.content.Context
import android.os.Build
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import java.util.UUID
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import org.json.JSONArray

private val Context.pairingDataStore by preferencesDataStore(name = "dsh_remote_pairing")

/**
 * 配对信息与本地偏好（DataStore）。
 *
 * 注意：令牌只存在本 App 私有 DataStore 里；App 已关闭备份（allowBackup=false），
 * 不写日志、不放进 WebView localStorage 以外的持久位置。
 */
class PairingStore(private val context: Context) {

    private object Keys {
        val ACTIVE = stringPreferencesKey("active_pairing")
        val RECENT = stringPreferencesKey("recent_pairings")
        val DEVICE_ID = stringPreferencesKey("device_id")
        val DEVICE_NAME = stringPreferencesKey("device_name")
        val NOTIFICATIONS = booleanPreferencesKey("notifications_enabled")
    }

    private val data: Flow<androidx.datastore.preferences.core.Preferences>
        get() = context.pairingDataStore.data

    suspend fun active(): PairingConfig? =
        data.first()[Keys.ACTIVE]?.let { PairingConfig.fromJson(it) }

    suspend fun saveActive(config: PairingConfig) {
        context.pairingDataStore.edit { prefs ->
            prefs[Keys.ACTIVE] = config.toJson().toString()
            prefs[Keys.RECENT] = upsertRecent(prefs[Keys.RECENT], config).toString()
        }
    }

    suspend fun clearActive() {
        context.pairingDataStore.edit { it.remove(Keys.ACTIVE) }
    }

    suspend fun recent(): List<PairingConfig> {
        val raw = data.first()[Keys.RECENT] ?: return emptyList()
        return try {
            val arr = JSONArray(raw)
            buildList {
                for (i in 0 until arr.length()) {
                    val item = arr.optJSONObject(i) ?: continue
                    val config = PairingConfig.fromJson(item) ?: continue
                    add(config)
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /** 供 UI 展示的默认设备名（未保存自定义名称时使用）。 */
    fun defaultDeviceNameText(): String = defaultDeviceName()

    suspend fun removeRecent(baseUrl: String) {
        context.pairingDataStore.edit { prefs ->
            val list = readRecent(prefs[Keys.RECENT]).filterNot { it.baseUrl == baseUrl }
            prefs[Keys.RECENT] = JSONArray().also { arr -> list.forEach { arr.put(it.toJson()) } }.toString()
        }
    }

    suspend fun notificationsEnabled(): Boolean =
        data.first()[Keys.NOTIFICATIONS] ?: true

    suspend fun setNotificationsEnabled(enabled: Boolean) {
        context.pairingDataStore.edit { it[Keys.NOTIFICATIONS] = enabled }
    }

    /** 安装级设备 id，首次使用时生成并持久化。 */
    suspend fun deviceId(): String {
        val existing = data.first()[Keys.DEVICE_ID]
        if (!existing.isNullOrBlank()) return existing
        val generated = "dev_" + UUID.randomUUID().toString().replace("-", "").take(20)
        context.pairingDataStore.edit { prefs ->
            if (prefs[Keys.DEVICE_ID].isNullOrBlank()) prefs[Keys.DEVICE_ID] = generated
        }
        return data.first()[Keys.DEVICE_ID] ?: generated
    }

    /** 本机设备名，默认取厂商 + 型号。 */
    suspend fun deviceName(): String {
        val stored = data.first()[Keys.DEVICE_NAME]
        if (!stored.isNullOrBlank()) return stored
        return defaultDeviceName()
    }

    suspend fun setDeviceName(name: String) {
        val trimmed = name.trim().take(48)
        if (trimmed.isNotEmpty()) {
            context.pairingDataStore.edit { it[Keys.DEVICE_NAME] = trimmed }
        }
    }

    /** 同步读取（Service 初始化等不方便挂起时使用的最小封装）。 */
    suspend fun snapshot(): Snapshot = Snapshot(
        active = active(),
        notificationsEnabled = notificationsEnabled(),
    )

    data class Snapshot(val active: PairingConfig?, val notificationsEnabled: Boolean)

    private fun upsertRecent(raw: String?, config: PairingConfig): JSONArray {
        val list = readRecent(raw).filterNot { it.baseUrl == config.baseUrl }
        val updated = (listOf(config) + list).take(MAX_RECENT)
        return JSONArray().also { arr -> updated.forEach { arr.put(it.toJson()) } }
    }

    private fun readRecent(raw: String?): List<PairingConfig> {
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            val arr = JSONArray(raw)
            buildList {
                for (i in 0 until arr.length()) {
                    arr.optJSONObject(i)?.let { obj ->
                        PairingConfig.fromJson(obj)?.let { add(it) }
                    }
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    companion object {
        private const val MAX_RECENT = 6

        fun defaultDeviceName(): String {
            val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
            val model = Build.MODEL?.trim().orEmpty()
            return when {
                manufacturer.isEmpty() && model.isEmpty() -> "Android"
                manufacturer.isEmpty() -> model
                model.isEmpty() -> manufacturer
                model.startsWith(manufacturer, ignoreCase = true) -> model
                else -> "$manufacturer $model"
            }.replaceFirstChar { it.uppercase() }.take(48)
        }
    }
}
