package io.github.hdixon67.cgmhub

import android.content.Context
import android.print.PrintAttributes
import android.print.PrintManager
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Prints the current page (the doctor report) with Android's print dialog, which also offers
 * "Save as PDF". JS: Capacitor.Plugins.Print.print({ name: "CGM Hub report" })
 */
@CapacitorPlugin(name = "Print")
class PrintPlugin : Plugin() {

    @PluginMethod
    fun print(call: PluginCall) {
        val name = call.getString("name") ?: "CGM Hub report"
        activity.runOnUiThread {
            try {
                val pm = activity.getSystemService(Context.PRINT_SERVICE) as PrintManager
                val adapter = bridge.webView.createPrintDocumentAdapter(name)
                pm.print(name, adapter, PrintAttributes.Builder().build())
                call.resolve(JSObject().put("started", true))
            } catch (e: Exception) {
                call.reject("Printing isn't available on this phone", e)
            }
        }
    }
}
