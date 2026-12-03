package com.myprogram.dsh_remote.debug

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.myprogram.dsh_remote.data.ConnectFailure
import com.myprogram.dsh_remote.data.GatewayConnector
import com.myprogram.dsh_remote.data.LanDiscovery
import com.myprogram.dsh_remote.data.PairingStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * 仅 debug 包启用的 adb 验证入口（release 不包含）：
 *
 * ```
 * adb shell am broadcast -a com.myprogram.dsh_remote.debug.DISCOVER
 * adb shell am broadcast -a com.myprogram.dsh_remote.debug.PROBE \
 *     --es urls "http://192.168.0.133:8765,http://10.0.0.5:8765"
 * adb shell am broadcast -n com.myprogram.dsh_remote/.debug.DebugBridgeReceiver \
 *     -a com.myprogram.dsh_remote.debug.PAIR --es url http://192.168.0.133:8765 \
 *     --es tokenName dsh_tok.txt      # token 预先通过 adb stdin 写入 app files 目录
 * ```
 *
 * 结果打到 logcat（tag=DebugBridge），不会记录 token。
 */
class DebugBridgeReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action != ACTION_DISCOVER && action != ACTION_PROBE && action != ACTION_PAIR) return
        val pending = goAsync()
        val appContext = context.applicationContext
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                when (action) {
                    ACTION_DISCOVER -> runDiscovery(appContext)
                    ACTION_PROBE -> runProbe(appContext, intent)
                    ACTION_PAIR -> runPair(appContext, intent)
                }
            } finally {
                pending.finish()
            }
        }
    }

    private suspend fun runDiscovery(context: Context) {
        val startedAt = System.currentTimeMillis()
        val found = LanDiscovery.discover(context)
        val elapsed = System.currentTimeMillis() - startedAt
        Log.i(
            TAG,
            "DISCOVER count=${found.size} elapsedMs=$elapsed " +
                found.joinToString(" | ") { gateway ->
                    "${gateway.hostName} urls=${gateway.urls.joinToString(",")} v=${gateway.version ?: "-"}"
                },
        )
    }

    private suspend fun runProbe(context: Context, intent: Intent) {
        val store = PairingStore(context)
        val active = store.active()
        if (active == null) {
            Log.w(TAG, "PROBE skipped: not paired (token unavailable)")
            return
        }
        val extraUrls = intent.getStringExtra(EXTRA_URLS)
            ?.split(',')
            ?.map { it.trim() }
            ?.filter { it.isNotEmpty() }
            .orEmpty()
        val candidates = if (extraUrls.isEmpty()) active.orderedUrls() else extraUrls
        Log.i(TAG, "PROBE start candidates=${candidates.joinToString(",")}")
        try {
            val config = GatewayConnector.test(
                candidates = candidates,
                token = active.token,
                deviceId = active.deviceId,
                deviceName = active.deviceName,
            ) { progress ->
                Log.i(
                    TAG,
                    "PROBE attempt=${progress.attempt}/${progress.maxAttempts} " +
                        "candidate=${progress.candidateIndex + 1}/${progress.candidateCount} " +
                        "address=${progress.address}",
                )
            }
            Log.i(
                TAG,
                "PROBE ok baseUrl=${config.baseUrl} hostName=${config.hostName ?: "-"} " +
                    "protocol=${com.myprogram.dsh_remote.data.GatewayApi.PROTOCOL_VERSION} " +
                    "candidates=${config.candidateUrls.joinToString(",")}",
            )
        } catch (e: ConnectFailure) {
            Log.w(
                TAG,
                "PROBE failed kind=${e.kind} attempted=${e.attemptedAddresses.joinToString(",")} " +
                    "hints=${e.hints.joinToString(" | ")} " +
                    "cause=${e.cause?.javaClass?.simpleName}:${e.cause?.message}",
            )
        } catch (e: Exception) {
            Log.w(TAG, "PROBE error ${e.javaClass.simpleName}: ${e.message}")
        }
    }

    private suspend fun runPair(context: Context, intent: Intent) {
        val url = intent.getStringExtra(EXTRA_URL)?.trim().orEmpty()
        val tokenName = intent.getStringExtra(EXTRA_TOKEN_NAME)?.trim().orEmpty()
        if (url.isEmpty() || tokenName.isEmpty()) {
            Log.w(TAG, "PAIR skipped: missing url/tokenName")
            return
        }
        val tokenFile = java.io.File(context.filesDir, tokenName)
        val token = runCatching { tokenFile.readText().trim() }.getOrNull().orEmpty()
        runCatching { tokenFile.delete() }
        if (token.isEmpty()) {
            Log.w(TAG, "PAIR skipped: token file missing or empty")
            return
        }
        val store = PairingStore(context)
        try {
            val config = GatewayConnector.connect(
                candidates = listOf(url),
                token = token,
                deviceId = store.deviceId(),
                deviceName = store.deviceName(),
            ) { progress ->
                Log.i(
                    TAG,
                    "PAIR attempt=${progress.attempt}/${progress.maxAttempts} address=${progress.address}",
                )
            }
            store.saveActive(config)
            Log.i(
                TAG,
                "PAIR ok baseUrl=${config.baseUrl} hostName=${config.hostName ?: "-"} " +
                    "device=${config.deviceName}",
            )
        } catch (e: ConnectFailure) {
            Log.w(
                TAG,
                "PAIR failed kind=${e.kind} attempted=${e.attemptedAddresses.joinToString(",")} " +
                    "hints=${e.hints.joinToString(" | ")}",
            )
        } catch (e: Exception) {
            Log.w(TAG, "PAIR error ${e.javaClass.simpleName}: ${e.message}")
        }
    }

    companion object {
        const val ACTION_DISCOVER = "com.myprogram.dsh_remote.debug.DISCOVER"
        const val ACTION_PROBE = "com.myprogram.dsh_remote.debug.PROBE"
        const val ACTION_PAIR = "com.myprogram.dsh_remote.debug.PAIR"
        const val EXTRA_URLS = "urls"
        const val EXTRA_URL = "url"
        const val EXTRA_TOKEN_NAME = "tokenName"
        private const val TAG = "DebugBridge"
    }
}
