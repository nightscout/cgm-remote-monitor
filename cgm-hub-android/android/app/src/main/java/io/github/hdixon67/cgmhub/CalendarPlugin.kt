package io.github.hdixon67.cgmhub

import android.Manifest
import android.content.ContentUris
import android.provider.CalendarContract
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

/**
 * Reads events from the calendars on this phone (Google Calendar syncs here), read-only.
 * Nothing is uploaded: CGM Hub only uses them for the "Today" card on Home.
 * JS: Capacitor.Plugins.Calendar.status() / request() / events({ start, end })
 */
@CapacitorPlugin(
    name = "Calendar",
    permissions = [Permission(alias = "calendar", strings = [Manifest.permission.READ_CALENDAR])]
)
class CalendarPlugin : Plugin() {

    private fun granted() = getPermissionState("calendar") == PermissionState.GRANTED

    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(JSObject().put("granted", granted()))
    }

    @PluginMethod
    fun request(call: PluginCall) {
        if (granted()) return call.resolve(JSObject().put("granted", true))
        requestPermissionForAlias("calendar", call, "afterRequest")
    }

    @PermissionCallback
    private fun afterRequest(call: PluginCall) {
        call.resolve(JSObject().put("granted", granted()))
    }

    @PluginMethod
    fun events(call: PluginCall) {
        if (!granted()) return call.reject("Calendar permission not granted")
        val start = call.getLong("start") ?: System.currentTimeMillis()
        val end = call.getLong("end") ?: (start + 24L * 3600 * 1000)
        val uri = CalendarContract.Instances.CONTENT_URI.buildUpon().also {
            ContentUris.appendId(it, start)
            ContentUris.appendId(it, end)
        }.build()
        val cols = arrayOf(
            CalendarContract.Instances.TITLE,
            CalendarContract.Instances.BEGIN,
            CalendarContract.Instances.END,
            CalendarContract.Instances.ALL_DAY,
            CalendarContract.Instances.EVENT_LOCATION,
            CalendarContract.Instances.CALENDAR_DISPLAY_NAME,
            CalendarContract.Instances.SELF_ATTENDEE_STATUS,
        )
        val out = JSArray()
        try {
            context.contentResolver.query(uri, cols, null, null, CalendarContract.Instances.BEGIN + " ASC")?.use { c ->
                while (c.moveToNext()) {
                    // skip invitations you declined
                    if (c.getInt(6) == CalendarContract.Attendees.ATTENDEE_STATUS_DECLINED) continue
                    out.put(JSObject().apply {
                        put("title", c.getString(0) ?: "")
                        put("start", c.getLong(1))
                        put("end", c.getLong(2))
                        put("allDay", c.getInt(3) == 1)
                        put("location", c.getString(4) ?: "")
                        put("calendar", c.getString(5) ?: "")
                    })
                }
            }
            call.resolve(JSObject().put("events", out))
        } catch (e: Exception) {
            call.reject("Couldn't read the calendar", e)
        }
    }
}
