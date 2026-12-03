package com.myprogram.dsh_remote.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.myprogram.dsh_remote.data.PairingStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * 开机恢复：若上次开着后台通知且仍有配对，尝试恢复前台服务。
 * 系统可能限制后台启动前台服务，失败时静默忽略（打开 App 后会自动恢复）。
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != Intent.ACTION_BOOT_COMPLETED) return
        val pending = goAsync()
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                val store = PairingStore(context.applicationContext)
                val snapshot = store.snapshot()
                if (snapshot.active != null && snapshot.notificationsEnabled) {
                    runCatching { NotificationWatchService.start(context.applicationContext) }
                }
            } finally {
                pending.finish()
            }
        }
    }
}
