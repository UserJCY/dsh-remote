package com.myprogram.dsh_remote

import android.app.Activity
import android.app.Application
import android.os.Bundle
import com.myprogram.dsh_remote.notification.Notifications
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import org.json.JSONObject

class DshRemoteApp : Application() {

    override fun onCreate() {
        super.onCreate()
        instance = this
        Notifications.createChannels(this)
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) {
                AppForeground.current++
            }

            override fun onActivityPaused(activity: Activity) {
                AppForeground.current = (AppForeground.current - 1).coerceAtLeast(0)
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivityStarted(activity: Activity) = Unit
            override fun onActivityStopped(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        })
    }

    companion object {
        @Volatile
        var instance: DshRemoteApp? = null
            private set

        /** 不受 Service 生命周期影响的应用级协程域（用于停止通知时落盘开关等）。 */
        val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    }
}

/** App 是否在前台（turn 通知只在后台弹）。 */
object AppForeground {
    @Volatile
    var current: Int = 0

    val isForeground: Boolean
        get() = current > 0
}

/**
 * 原生 → Web 的非请求事件（如 notice）。由 MainActivity 收集后经 JS 桥转发。
 */
object NativeEventBus {

    data class Event(val type: String, val payload: JSONObject)

    private val _events = MutableSharedFlow<Event>(extraBufferCapacity = 16)
    val events: SharedFlow<Event> = _events.asSharedFlow()

    fun emit(type: String, payload: JSONObject) {
        _events.tryEmit(Event(type, payload))
    }
}
