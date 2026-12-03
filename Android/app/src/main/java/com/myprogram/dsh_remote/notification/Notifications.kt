package com.myprogram.dsh_remote.notification

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.myprogram.dsh_remote.MainActivity
import com.myprogram.dsh_remote.R
import com.myprogram.dsh_remote.data.FileDownloader
import com.myprogram.dsh_remote.service.NotificationWatchService

/**
 * 通知渠道与通知构建（渠道 id 见 docs/ANDROID-BRIDGE.md §5）：
 * - `remote`：普通通知（审批 / 提问 / 下载等），可静音；
 * - `remote_reply`：agent 回复完成，高优先级、默认提示音 + 震动；
 * - `connection`：常驻通知服务，低优先级、静默。
 */
object Notifications {

    const val CHANNEL_REMOTE = "remote"
    const val CHANNEL_REPLY = "remote_reply"
    const val CHANNEL_CONNECTION = "connection"

    const val ID_CONNECTION = 0x100
    const val ID_TURN = 0x101
    const val ID_APPROVAL = 0x102
    const val ID_QUESTION = 0x103
    const val ID_PAIRING_LOST = 0x104
    const val ID_DOWNLOAD_BASE = 0x300

    private const val PENDING_CONNECTION = 0x10
    private const val PENDING_SESSION_BASE = 0x700

    /** 回复完成通知的震动节奏：立即 150ms，停 80ms，再 150ms。 */
    private val REPLY_VIBRATION = longArrayOf(0, 150, 80, 150)

    fun createChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_CONNECTION,
                context.getString(R.string.notif_channel_connection),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = context.getString(R.string.notif_channel_connection_desc)
                setShowBadge(false)
                enableVibration(false)
                setSound(null, null)
            },
        )
        val remote = NotificationChannel(
            CHANNEL_REMOTE,
            context.getString(R.string.notif_channel_remote),
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = context.getString(R.string.notif_channel_remote_desc)
        }
        manager.createNotificationChannel(remote)
        // 用户明确要求：每次 agent 回复完成都要有声音 + 震动提醒。
        val reply = NotificationChannel(
            CHANNEL_REPLY,
            context.getString(R.string.notif_channel_reply),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = context.getString(R.string.notif_channel_reply_desc)
            setShowBadge(true)
            enableVibration(true)
            vibrationPattern = REPLY_VIBRATION
            enableLights(true)
            lightColor = 0xFF3B82F6.toInt()
            val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
            val audioAttributes = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            setSound(sound, audioAttributes)
        }
        manager.createNotificationChannel(reply)
    }

    // ---- 统一发送（无通知权限时静默跳过） ----

    /** 发通知；Android 13+ 没有 POST_NOTIFICATIONS 权限时不报错、直接跳过。 */
    fun post(context: Context, id: Int, notification: Notification) {
        postInternal(context, null, id, notification)
    }

    fun post(context: Context, tag: String, id: Int, notification: Notification) {
        postInternal(context, tag, id, notification)
    }

    @SuppressLint("MissingPermission")
    private fun postInternal(context: Context, tag: String?, id: Int, notification: Notification) {
        if (!canPostNotifications(context)) return
        runCatching {
            val manager = NotificationManagerCompat.from(context)
            if (tag == null) manager.notify(id, notification) else manager.notify(tag, id, notification)
        }
    }

    fun canPostNotifications(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    // ---- 常驻连接通知 ----

    fun connectionNotification(context: Context, hostName: String?): Notification {
        val text = if (hostName.isNullOrBlank()) {
            context.getString(R.string.notif_service_connecting)
        } else {
            context.getString(R.string.notif_service_connected, hostName)
        }
        val stopIntent = PendingIntent.getService(
            context,
            PENDING_CONNECTION,
            Intent(context, NotificationWatchService::class.java)
                .setAction(NotificationWatchService.ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val repairIntent = PendingIntent.getActivity(
            context,
            PENDING_CONNECTION + 1,
            Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                .putExtra(MainActivity.EXTRA_SCREEN, MainActivity.SCREEN_PAIRING),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(context, CHANNEL_CONNECTION)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.notif_service_title))
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(contentIntent(context, null))
            .addAction(0, context.getString(R.string.web_repair), repairIntent)
            .addAction(0, context.getString(R.string.notif_stop_watch), stopIntent)
            .build()
    }

    // ---- 业务通知 ----

    /**
     * agent 回复完成通知：高优先级渠道（默认提示音 + 震动），标题为会话名，
     * 正文为回复预览（≤120 字符），BigTextStyle 展开完整预览。
     */
    fun turnNotification(
        context: Context,
        sessionId: String,
        sessionTitle: String?,
        reason: String?,
        preview: String? = null,
    ): Notification {
        val title = sessionTitle?.takeIf { it.isNotBlank() } ?: context.getString(R.string.app_name)
        val reasonText = when (reason) {
            "cancelled" -> context.getString(R.string.notif_reply_reason_cancelled)
            "error" -> context.getString(R.string.notif_reply_reason_error)
            else -> context.getString(R.string.notif_reply_reason_done)
        }
        val content = preview?.trim()?.takeIf { it.isNotBlank() }
        val shortText = when {
            content == null -> reasonText
            content.length <= 120 -> content
            else -> content.take(120) + "…"
        }
        val bigText = if (content == null) {
            reasonText
        } else {
            "$reasonText\n$content"
        }
        val builder = NotificationCompat.Builder(context, CHANNEL_REPLY)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(shortText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(bigText))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setAutoCancel(true)
            .setWhen(System.currentTimeMillis())
            .setContentIntent(contentIntent(context, sessionId))
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            // Android 8 以下没有渠道，震动节奏在 builder 上设置
            builder.setVibrate(REPLY_VIBRATION)
        }
        return builder.build()
    }

    fun approvalNotification(
        context: Context,
        sessionId: String,
        sessionTitle: String?,
        approvalTitle: String?,
        description: String?,
    ): Notification {
        val text = listOfNotNull(
            sessionTitle?.takeIf { it.isNotBlank() },
            approvalTitle?.takeIf { it.isNotBlank() },
            description?.takeIf { it.isNotBlank() },
        ).joinToString(" · ")
        val title = context.getString(R.string.notif_approval_title)
        return NotificationCompat.Builder(context, CHANNEL_REMOTE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(text.ifBlank { title })
            .setStyle(NotificationCompat.BigTextStyle().bigText(text.ifBlank { title }))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(contentIntent(context, sessionId))
            .build()
    }

    fun questionNotification(
        context: Context,
        sessionId: String,
        sessionTitle: String?,
        question: String?,
    ): Notification {
        val text = listOfNotNull(
            sessionTitle?.takeIf { it.isNotBlank() },
            question?.takeIf { it.isNotBlank() },
        ).joinToString(" · ")
        val title = context.getString(R.string.notif_question_title)
        return NotificationCompat.Builder(context, CHANNEL_REMOTE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(text.ifBlank { title })
            .setStyle(NotificationCompat.BigTextStyle().bigText(text.ifBlank { title }))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(contentIntent(context, sessionId))
            .build()
    }

    fun pairingLostNotification(context: Context): Notification {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(MainActivity.EXTRA_SCREEN, MainActivity.SCREEN_PAIRING)
        val pending = PendingIntent.getActivity(
            context,
            PENDING_SESSION_BASE + 1,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(context, CHANNEL_REMOTE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.notif_pairing_lost_title))
            .setContentText(context.getString(R.string.notif_pairing_lost_text))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(pending)
            .build()
    }

    // ---- 下载通知 ----

    fun downloadProgress(context: Context, name: String, received: Long, total: Long): Notification {
        val progress = if (total > 0) ((received * 100) / total).toInt() else 0
        val text = if (total > 0) {
            context.getString(R.string.notif_download_progress, formatBytes(received), formatBytes(total))
        } else {
            formatBytes(received)
        }
        return NotificationCompat.Builder(context, CHANNEL_REMOTE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.notif_downloading, name))
            .setContentText(text)
            .setProgress(if (total > 0) 100 else 0, progress, total <= 0)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .build()
    }

    fun downloadDone(
        context: Context,
        name: String,
        uri: Uri,
        mime: String?,
    ): Notification {
        val resolvedMime = mime ?: FileDownloader.guessMime(name)
        val open = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, resolvedMime)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val pending = PendingIntent.getActivity(
            context,
            PENDING_SESSION_BASE + name.hashCode().and(0xFF),
            open,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(context, CHANNEL_REMOTE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.notif_download_done, name))
            .setContentText(context.getString(R.string.notif_download_done_text))
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()
    }

    fun downloadFailed(context: Context, name: String): Notification =
        NotificationCompat.Builder(context, CHANNEL_REMOTE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.notif_download_failed, name))
            .setAutoCancel(true)
            .build()

    // ---- 工具 ----

    private fun contentIntent(context: Context, sessionId: String?): PendingIntent {
        val requestCode = if (sessionId == null) {
            PENDING_CONNECTION
        } else {
            PENDING_SESSION_BASE + sessionId.hashCode().and(0x3FF)
        }
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(MainActivity.EXTRA_SESSION_ID, sessionId)
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    fun downloadNotificationId(name: String): Int = ID_DOWNLOAD_BASE + (name.hashCode() and 0x3F)

    private fun formatBytes(bytes: Long): String {
        if (bytes < 1024) return "$bytes B"
        val kb = bytes / 1024.0
        if (kb < 1024) return String.format(java.util.Locale.US, "%.1f KB", kb)
        val mb = kb / 1024.0
        if (mb < 1024) return String.format(java.util.Locale.US, "%.1f MB", mb)
        return String.format(java.util.Locale.US, "%.2f GB", mb / 1024.0)
    }
}
