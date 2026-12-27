package com.pocketagents.ui

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.io.File

internal const val DEFAULT_BRIDGE_PORT = 8788
internal const val DEFAULT_DEV_TOKEN = "dev-token"
internal const val BRIDGE_HOST = "127.0.0.1"
internal const val DEFAULT_PROJECT_ID = "default"
internal const val DEFAULT_AGENT_ID = "agent-lead-gen"

/** Run [block] on the Android main thread, or synchronously on a plain JVM (tests). */
internal fun runOnMainThread(block: () -> Unit) {
    try {
        val mainLooper = Looper.getMainLooper()
        if (Looper.myLooper() == mainLooper) block() else Handler(mainLooper).post(block)
    } catch (_: Exception) {
        block()
    }
}

/** Read the persisted runtime bridge port/token written by the `:agent` process. */
internal fun readBridgeConfig(context: Context?): Pair<Int, String> {
    var port = DEFAULT_BRIDGE_PORT
    var token = DEFAULT_DEV_TOKEN
    context?.filesDir?.let { dir ->
        com.pocketagents.bridge.BridgeClient.authFile = File(dir, "bridge_auth.json")
        try {
            val json = JSONObject(File(dir, "bridge_auth.json").readText())
            port = json.optInt("port", DEFAULT_BRIDGE_PORT)
            token = json.optString("token", DEFAULT_DEV_TOKEN).takeIf { it.isNotEmpty() } ?: DEFAULT_DEV_TOKEN
        } catch (_: Exception) {
            /* defaults */
        }
    }
    return port to token
}
