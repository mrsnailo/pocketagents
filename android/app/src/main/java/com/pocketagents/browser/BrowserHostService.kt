package com.pocketagents.browser

import android.app.Service
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.Process
import android.os.RemoteException
import android.util.Log
import android.webkit.WebView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/** Messenger protocol between the supervisor (`:main`) and [BrowserHostService] (`:browser`). */
object BrowserHostProtocol {
    const val MSG_EXECUTE = 1
    const val MSG_RESULT = 2
    const val MSG_TASK_SCOPE = 3
    const val MSG_SETTINGS = 4
    /** `:browser` → supervisor: a [BrowserEvent] as JSON (page, navigation_blocked, dialog…). */
    const val MSG_EVENT = 5
    const val KEY_JSON = "json"
}

/**
 * Bound service hosting the WebView in its own `:browser` process, so page memory
 * never counts against the 25 MB supervisor budget. It lives only while the
 * supervisor is bound; when the last client unbinds the WebView is destroyed and
 * the process exits rather than lingering as a cached process.
 */
class BrowserHostService : Service() {

    private lateinit var executor: WebViewExecutor
    private lateinit var messenger: Messenger
    private val serviceJob = SupervisorJob()
    private val serviceScope = CoroutineScope(serviceJob + Dispatchers.IO)
    /** Supervisor's reply messenger, learned from MSG_EXECUTE; events go back through it. */
    @Volatile private var eventReplyTo: Messenger? = null

    private fun jsonArrayToStringList(array: JSONArray?): List<String> {
        if (array == null) return emptyList()
        val list = mutableListOf<String>()
        for (i in 0 until array.length()) {
            val s = array.optString(i)
            if (s.isNotBlank()) list.add(s)
        }
        return list
    }

    private fun jsonArrayToStringSet(array: JSONArray?): Set<String> {
        if (array == null) return emptySet()
        val set = mutableSetOf<String>()
        for (i in 0 until array.length()) {
            val s = array.optString(i)
            if (s.isNotBlank()) set.add(s)
        }
        return set
    }

    private fun jsonToStringOpt(obj: JSONObject, key: String): String? {
        val v = obj.optString(key)
        return if (v.isNotBlank()) v else null
    }

    override fun onCreate() {
        super.onCreate()
        // Separate WebView data directory for this process (required: Android forbids
        // two processes sharing one WebView data directory). Must precede any WebView use.
        try {
            WebView.setDataDirectorySuffix(DATA_DIR_SUFFIX)
        } catch (e: IllegalStateException) {
            Log.w(TAG, "WebView data directory already initialised", e)
        }
        // chrome://inspect on a computer can see agent pages: always in debug builds, in release
        // only when the owner turned it on in Settings › Diagnostics.
        if (com.pocketagents.BuildConfig.DEBUG || BrowserDebugPrefs.inspectable(this)) WebView.setWebContentsDebuggingEnabled(true)
        executor = WebViewExecutor(this)
        // No task exists yet: incognito profiles left by a killed process are deleted now.
        executor.getSpaceManager().purgeStaleEphemeral()
        BrowserLiveStore.executor = executor
        // Events are raised inside :browser; forward them to the supervisor, which
        // relays them to the runtime as `browser.event` (design §6.1).
        BrowserTunnelManager.setEventCallback { event -> sendEvent(event) }
        // B1.1: screenshot retention on process start (off main thread)
        serviceScope.launch { executor.cleanupScreenshots() }
        messenger = Messenger(Handler(Looper.getMainLooper()) { msg -> handle(msg); true })
    }

    override fun onBind(intent: Intent?): IBinder = messenger.binder

    override fun onUnbind(intent: Intent?): Boolean {
        stopSelf()
        return false
    }

    override fun onDestroy() {
        if (BrowserLiveStore.executor === executor) BrowserLiveStore.executor = null
        serviceJob.cancel()
        executor.cleanupScreenshots()
        serviceScope.launch { executor.cleanupAll() }
        super.onDestroy()
        // Nothing else runs in :browser; exit so the page's memory is returned now.
        Process.killProcess(Process.myPid())
    }

    private fun handle(msg: Message) {
        when (msg.what) {
            BrowserHostProtocol.MSG_EXECUTE -> {
                val replyTo = msg.replyTo ?: return
                eventReplyTo = replyTo
                val raw = msg.data?.getString(BrowserHostProtocol.KEY_JSON) ?: return
                val action = try {
                    BrowserFrames.actionFromJson(JSONObject(raw))
                } catch (_: Exception) {
                    return
                }
                executor.execute(action) { result -> reply(replyTo, result) }
            }
            BrowserHostProtocol.MSG_TASK_SCOPE -> {
                val raw = msg.data?.getString(BrowserHostProtocol.KEY_JSON) ?: return
                try {
                    val taskScope = JSONObject(raw)
                    if (taskScope.optString("type") == "task_mode") {
                        handleTaskMode(taskScope)
                        return
                    }
                    val taskId = taskScope.optString("taskId", "")
                    val domains = jsonArrayToStringList(taskScope.optJSONArray("domains"))
                    val httpHosts = jsonArrayToStringSet(taskScope.optJSONArray("httpHosts"))
                    val space = jsonToStringOpt(taskScope, "space")
                    val spaceKey = jsonToStringOpt(taskScope, "spaceKey")
                    executor.setTaskScope(taskId, domains, httpHosts, space, spaceKey)
                } catch (_: Exception) {
                    // ignore
                }
            }
            BrowserHostProtocol.MSG_SETTINGS -> {
                val raw = msg.data?.getString(BrowserHostProtocol.KEY_JSON) ?: return
                val replyTo = msg.replyTo ?: run {
                    Log.w(TAG, "Settings request without a reply messenger; dropped")
                    return
                }
                val payload = runCatching { JSONObject(raw) }.getOrNull() ?: return
                handleSettings(payload, replyTo)
            }
        }
    }

    /** Mode change from the runtime mode machine (via supervisor): drives the live view. */
    private fun handleTaskMode(frame: JSONObject) {
        val taskId = frame.optString("taskId").takeIf { it.isNotBlank() } ?: return
        BrowserLiveStore.update(taskId) {
            LiveTaskReducer.applyMode(it, frame.optString("mode"), frame.optString("reason"), frame.optString("message"), frame.optString("note"))
        }
    }

    private fun sendEvent(event: BrowserEvent) {
        val target = eventReplyTo ?: return
        val json = JSONObject().apply {
            put("taskId", event.taskId)
            put("type", event.type)
            event.url?.let { put("url", it) }
            event.title?.let { put("title", it) }
            event.detail?.let { put("detail", it) }
            put("at", event.at)
        }.toString()
        val message = Message.obtain(null, BrowserHostProtocol.MSG_EVENT).apply {
            data = Bundle().apply { putString(BrowserHostProtocol.KEY_JSON, json) }
        }
        try {
            target.send(message)
        } catch (e: RemoteException) {
            eventReplyTo = null
        }
    }

    private fun handleSettings(payload: JSONObject, replyTo: Messenger) {
        val type = payload.optString("type", "")
        val requestId = payload.optString("requestId", "")
        when (type) {
            "settings_cookies" -> handleSettingsCookies(replyTo, requestId)
            "settings_clear_space" -> handleSettingsClearSpace(payload, replyTo, requestId)
            "settings_clear_data" -> handleSettingsClearData(replyTo, requestId)
            "settings_capabilities" -> handleSettingsCapabilities(replyTo, requestId)
        }
    }

    /** Report WebView multi-profile support and the installed WebView version. */
    private fun handleSettingsCapabilities(replyTo: Messenger, requestId: String) {
        val payload = JSONObject()
        try {
            val supported = executor.getSpaceManager().isMultiProfileSupported
            payload.put("multiProfileSupport", if (supported) "supported" else "unsupported")
            androidx.webkit.WebViewCompat.getCurrentWebViewPackage(this)?.let { pkg ->
                pkg.versionName?.let { payload.put("webViewVersion", it) }
                payload.put("webViewPackage", pkg.packageName)
            }
        } catch (e: Exception) {
            Log.w(TAG, "WebView capability query failed", e)
            payload.put("error", e.javaClass.simpleName)
        }
        sendSettingsResponse(replyTo, "browser.settings.capabilities.response", requestId, payload)
    }

    private fun handleSettingsCookies(replyTo: Messenger, requestId: String) {
        // Query CookieManager for owner space cookie domains
        val cookieManager = android.webkit.CookieManager.getInstance()
        // Get cookies for all known domains from tasks
        val domains = executor.getKnownDomains()
        val result = mutableListOf<JSONObject>()
        for (domain in domains) {
            val cookies = cookieManager.getCookie("https://$domain")
            if (cookies != null && cookies.isNotBlank()) {
                val obj = JSONObject().apply {
                    put("domain", domain)
                    put("lastUsed", System.currentTimeMillis()) // approximate
                }
                result.add(obj)
            }
        }
        sendSettingsResponse(replyTo, "browser.settings.cookies.response", requestId, JSONObject().put("domains", JSONArray(result)))
    }

    private fun handleSettingsClearSpace(payload: JSONObject, replyTo: Messenger, requestId: String) {
        val space = payload.optString("space", "")
        serviceScope.launch {
            var ok = false
            var error: String? = null
            try {
                if (space.startsWith("ephemeral:")) {
                    val spaceKey = space.substringAfter(":")
                    executor.getSpaceManager().cleanupEphemeral(spaceKey)
                    ok = true
                } else if (space.startsWith("agent:")) {
                    val spaceKey = space.substringAfter(":")
                    // Agent spaces are not deleted, just cleared
                    executor.getSpaceManager().cleanupAll() // This clears all non-owner profiles
                    ok = true
                } else {
                    error = "Cannot clear owner space"
                }
            } catch (e: Exception) {
                error = e.message
            }
            sendSettingsResponse(replyTo, "browser.settings.clearSpace.response", requestId, JSONObject().put("ok", ok).put("error", error ?: ""))
        }
    }

    private fun handleSettingsClearData(replyTo: Messenger, requestId: String) {
        serviceScope.launch {
            var ok = false
            var error: String? = null
            try {
                executor.cleanupAll()
                ok = true
            } catch (e: Exception) {
                error = e.message
            }
            sendSettingsResponse(replyTo, "browser.settings.clearData.response", requestId, JSONObject().put("ok", ok).put("error", error ?: ""))
        }
    }

    private fun sendSettingsResponse(replyTo: Messenger, frameType: String, requestId: String, payload: JSONObject) {
        val json = JSONObject().apply {
            put("v", 1)
            put("id", requestId)
            put("type", frameType)
            put("ts", System.currentTimeMillis())
            put("payload", payload)
        }.toString()
        val message = Message.obtain(null, BrowserHostProtocol.MSG_SETTINGS).apply {
            data = Bundle().apply { putString(BrowserHostProtocol.KEY_JSON, json) }
        }
        try {
            replyTo.send(message)
        } catch (e: RemoteException) {
            Log.w(TAG, "Failed to send settings response", e)
        }
    }

    private fun reply(replyTo: Messenger, result: BrowserResult) {
        val message = Message.obtain(null, BrowserHostProtocol.MSG_RESULT).apply {
            data = Bundle().apply {
                putString(BrowserHostProtocol.KEY_JSON, BrowserFrames.resultToJson(result).toString())
            }
        }
        try {
            replyTo.send(message)
        } catch (e: RemoteException) {
            Log.w(TAG, "Supervisor went away before result ${result.actionId}", e)
        }
    }

    companion object {
        private const val TAG = "BrowserHostService"
        const val DATA_DIR_SUFFIX = "browser"
    }
}
