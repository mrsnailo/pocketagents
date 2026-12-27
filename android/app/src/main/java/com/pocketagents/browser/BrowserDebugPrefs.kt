package com.pocketagents.browser

import android.content.Context

/**
 * Owner opt-in (Settings › Diagnostics) to let Chrome on a computer inspect agent pages over adb
 * (chrome://inspect). Off by default; debug builds are always inspectable. Read by `:browser` when
 * it starts, so a change applies the next time the browser process starts.
 */
object BrowserDebugPrefs {
    private const val FILE = "pa_browser_debug"
    private const val KEY_INSPECT = "inspect"

    fun inspectable(context: Context): Boolean =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean(KEY_INSPECT, false)

    fun setInspectable(context: Context, on: Boolean) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean(KEY_INSPECT, on).commit()
    }
}
