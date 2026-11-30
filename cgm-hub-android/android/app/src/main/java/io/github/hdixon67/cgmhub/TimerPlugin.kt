package io.github.hdixon67.cgmhub

import android.content.Intent
import android.provider.AlarmClock
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Starts a countdown in the phone's own Clock app, e.g. "eat in 15 minutes" after a pre-bolus.
 * It rings even if CGM Hub is closed. JS: Capacitor.Plugins.Timer.start({ seconds: 900, label: "Time to eat" })
 */
@CapacitorPlugin(name = "Timer")
class TimerPlugin : Plugin() {

    @PluginMethod
    fun start(call: PluginCall) {
        val seconds = call.getInt("seconds") ?: return call.reject("seconds is required")
        val intent = Intent(AlarmClock.ACTION_SET_TIMER).apply {
            putExtra(AlarmClock.EXTRA_LENGTH, seconds.coerceIn(1, 24 * 3600))
            putExtra(AlarmClock.EXTRA_MESSAGE, call.getString("label") ?: "CGM Hub")
            putExtra(AlarmClock.EXTRA_SKIP_UI, true)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            activity.startActivity(intent)
            call.resolve(JSObject().put("started", true))
        } catch (e: Exception) {
            call.reject("No clock app could start a timer", e)
        }
    }
}
