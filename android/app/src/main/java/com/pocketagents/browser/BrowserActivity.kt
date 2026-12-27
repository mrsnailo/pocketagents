package com.pocketagents.browser

import android.annotation.SuppressLint
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.Uri
import android.os.Bundle
import android.os.IBinder
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemePrefsStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

/**
 * Live view of a browser task (design §6.1). Runs in `:browser` next to
 * [BrowserHostService] and re-parents the task's existing WebView into its own
 * window — same page, session and cookies, no reload. The owner watches the
 * agent (AGENT: input blocked by an overlay), takes over (YOU: full touch and
 * keyboard), hands back with a note, or stops the task. Mode changes go to the
 * runtime mode machine over the loopback bridge; `task_mode` from the
 * supervisor and the runtime's `browser.mode` broadcasts drive the UI.
 */
class BrowserActivity : ComponentActivity() {

    private lateinit var taskId: String
    private lateinit var container: FrameLayout
    private var webView: WebView? = null
    private var bridge: BridgeClient? = null
    private val bridgeConnected = MutableStateFlow(false)
    private val hasPage = MutableStateFlow<Boolean?>(null)
    private var bound = false
    private var serviceConnected = false
    private var pendingTakeOver = false
    /** Opened from Settings to browse as the owner; no task, so the task paths below are skipped. */
    private var ownerMode = false

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {
            serviceConnected = true
            if (!ownerMode) attachWebView()
        }
        override fun onServiceDisconnected(name: ComponentName) {
            serviceConnected = false
            if (!ownerMode) detachWebView()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // Must precede any WebView use in this process; the service may not exist yet.
        try {
            WebView.setDataDirectorySuffix(BrowserHostService.DATA_DIR_SUFFIX)
        } catch (_: IllegalStateException) { /* already set by the service */ }
        if (com.pocketagents.BuildConfig.DEBUG || BrowserDebugPrefs.inspectable(this)) WebView.setWebContentsDebuggingEnabled(true)
        super.onCreate(savedInstanceState)
        com.pocketagents.bridge.BridgeClient.authFile = java.io.File(filesDir, "bridge_auth.json")
        enableEdgeToEdge()
        if (intent.getBooleanExtra(EXTRA_OWNER_BROWSE, false)) {
            openOwnerBrowser()
            return
        }
        val id = taskIdFrom(intent)
        if (id == null) {
            finish()
            return
        }
        taskId = id
        seedFromIntent(intent)
        container = FrameLayout(this)
        // Binding keeps :browser and its WebViews alive while the owner watches.
        bound = bindService(Intent(this, BrowserHostService::class.java), connection, Context.BIND_AUTO_CREATE)
        connectBridge()

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                BrowserLiveStore.flow(taskId).collect {
                    // Opened while waiting for approval or starting: attach once the page exists.
                    if (webView == null && serviceConnected && LiveViewAttach.shouldRetry(it)) attachWebView()
                    applyInputMode(it.mode)
                }
            }
        }

        setContent {
            val prefs = remember { ThemePrefsStore(this).load() }
            PaTheme(accentId = prefs.accentId, mode = prefs.mode) {
                val state by BrowserLiveStore.flow(taskId).collectAsState()
                val page by hasPage.collectAsState()
                val connected by bridgeConnected.collectAsState()
                BrowserLiveScreen(
                    state = state,
                    hasPage = page,
                    bridgeConnected = connected,
                    pageView = container,
                    onBack = { finish() },
                    onTakeOver = ::takeOver,
                    onHandBack = ::handBack,
                    onStop = ::stopTask,
                )
            }
        }
    }

    /**
     * Settings › Browser › Open browser: the owner browses on their own, in the `owner` Space that
     * agents use by default, so signing in here signs agents in too. No task, agent or runtime.
     */
    private fun openOwnerBrowser() {
        ownerMode = true
        // Keep :browser alive while the owner browses, like the live view does.
        bound = bindService(Intent(this, BrowserHostService::class.java), connection, Context.BIND_AUTO_CREATE)
        val view = newOwnerWebView(this)
        webView = view
        lifecycleScope.launch {
            // The profile must be set before the first load.
            runCatching { SpaceManager(applicationContext).applyProfile(view, "owner") }
            view.loadUrl(OwnerBrowser.START_URL)
        }
        setContent {
            val prefs = remember { ThemePrefsStore(this).load() }
            PaTheme(accentId = prefs.accentId, mode = prefs.mode) {
                OwnerBrowserScreen(webView = view, onClose = { finish() })
            }
        }
        onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { if (view.canGoBack()) view.goBack() else finish() }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.getBooleanExtra(EXTRA_OWNER_BROWSE, false)) return
        val next = taskIdFrom(intent) ?: return
        if (next != taskId) {
            setIntent(intent)
            recreate()
        } else {
            seedFromIntent(intent)
            consumePendingTakeOver()
        }
    }

    override fun onDestroy() {
        if (ownerMode) {
            android.webkit.CookieManager.getInstance().flush()
            webView?.let { (it.parent as? ViewGroup)?.removeView(it); it.destroy() }
            webView = null
        } else {
            detachWebView()
        }
        if (bound) {
            runCatching { unbindService(connection) }
            bound = false
        }
        bridge?.disconnect()
        bridge = null
        super.onDestroy()
    }

    /** The chat card's "Take over" already expressed intent: switch to YOU without a second tap. */
    private fun consumePendingTakeOver() {
        if (!pendingTakeOver) return
        val mode = BrowserLiveStore.current(taskId).mode
        if (mode == "HUMAN" || mode == "CLOSED") {
            pendingTakeOver = false
            return
        }
        if (takeOver()) pendingTakeOver = false
    }

    private fun seedFromIntent(intent: Intent) {
        if (intent.getBooleanExtra(EXTRA_TAKE_OVER, false)) pendingTakeOver = true
        val agentName = intent.getStringExtra(EXTRA_AGENT_NAME)
            ?: intent.data?.getQueryParameter("agent")
        val mode = intent.getStringExtra(EXTRA_MODE)
        val reason = intent.getStringExtra(EXTRA_REASON) ?: intent.data?.getQueryParameter("reason")
        val waiting = intent.getStringExtra(EXTRA_STATUS) == "waiting"
        BrowserLiveStore.update(taskId) { s ->
            val withName = if (!agentName.isNullOrBlank()) s.copy(agentName = agentName) else s
            val named = if (waiting && withName.url == null && withName.mode != "CLOSED") withName.copy(pending = true) else withName
            when {
                mode == "PAUSED" -> LiveTaskReducer.applyTakeover(named, reason, null, null)
                mode != null && named.url == null -> LiveTaskReducer.applyMode(named, mode)
                else -> named
            }
        }
    }

    private fun attachWebView() {
        if (webView != null) return
        val view = BrowserLiveStore.executor?.attachLive(taskId, this)
        if (view == null) {
            hasPage.value = false
            return
        }
        container.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        webView = view
        hasPage.value = true
        BrowserLiveStore.update(taskId) { LiveTaskReducer.applyPage(it, view.url, view.title) }
        applyInputMode(BrowserLiveStore.current(taskId).mode)
    }

    private fun detachWebView() {
        val view = webView ?: return
        webView = null
        view.setOnTouchListener(null)
        BrowserLiveStore.executor?.detachLive(taskId, view) ?: (view.parent as? ViewGroup)?.removeView(view)
    }

    /** YOU mode: full touch + keyboard. Otherwise the page cannot take input (native guard under the overlay). */
    @SuppressLint("ClickableViewAccessibility")
    private fun applyInputMode(mode: String) {
        val view = webView ?: return
        val ownerHasControl = mode == "HUMAN"
        view.setOnTouchListener { _, _ -> !ownerHasControl }
        view.isFocusable = ownerHasControl
        view.isFocusableInTouchMode = ownerHasControl
        if (!ownerHasControl && view.hasFocus()) {
            view.clearFocus()
            (getSystemService(INPUT_METHOD_SERVICE) as? InputMethodManager)?.hideSoftInputFromWindow(view.windowToken, 0)
        }
    }

    // ---- Bridge: owner mode changes to the runtime mode machine --------------

    private fun connectBridge() {
        lifecycleScope.launch {
            val (port, token) = withContext(Dispatchers.IO) { readBridgeAuth() }
            val client = BridgeClient("ws://127.0.0.1:$port", token)
            client.onReady = {
                bridgeConnected.value = true
                runOnUiThread { consumePendingTakeOver() }
            }
            client.onDisconnected = { bridgeConnected.value = false }
            client.onError = { _, _, _ -> bridgeConnected.value = false }
            client.onMessage = { type, payload, _ -> runOnUiThread { handleFrame(type, payload) } }
            bridge = client
            client.connect()
        }
    }

    private fun handleFrame(type: String, payload: JSONObject) {
        if (payload.optString("taskId") != taskId) return
        when (type) {
            "browser.mode" -> BrowserLiveStore.update(taskId) {
                LiveTaskReducer.applyMode(it, payload.optString("mode"), payload.optString("reason"), payload.optString("message"), payload.optString("note"))
            }
            "browser.takeover" -> BrowserLiveStore.update(taskId) {
                LiveTaskReducer.applyTakeover(it, payload.optString("reason"), payload.optString("message"), payload.optString("agentName"))
            }
            "browser.task" -> when {
                payload.optString("op") == "close" || payload.optString("status") == "closed" ->
                    BrowserLiveStore.update(taskId) { LiveTaskReducer.applyClose(it) }
                payload.optString("op") == "open" -> BrowserLiveStore.update(taskId) { LiveTaskReducer.applyApproved(it) }
            }
        }
    }

    private fun sendMode(mode: String, reason: String, note: String? = null): Boolean {
        val client = bridge?.takeIf { it.isConnected() } ?: return false
        client.send("browser.mode", LiveViewFrames.mode(taskId, mode, reason, note))
        return true
    }

    private fun takeOver(): Boolean {
        if (!sendMode("HUMAN", "owner")) return false
        BrowserLiveStore.update(taskId) { LiveTaskReducer.applyMode(it, "HUMAN") }
        return true
    }

    private fun handBack(note: String): Boolean {
        if (!sendMode("AGENT", "hand_back", note.take(LiveViewFrames.NOTE_MAX))) return false
        BrowserLiveStore.update(taskId) { LiveTaskReducer.applyMode(it, "AGENT", note = note) }
        return true
    }

    private fun stopTask(): Boolean {
        if (!sendMode("CLOSED", "stop")) return false
        BrowserLiveStore.update(taskId) { LiveTaskReducer.applyMode(it, "CLOSED", "stop") }
        return true
    }

    private fun readBridgeAuth(): Pair<Int, String> {
        var port = 8788
        var token = "dev-token"
        try {
            val json = JSONObject(File(filesDir, "bridge_auth.json").readText())
            port = json.optInt("port", port)
            token = json.optString("token", token).ifBlank { token }
        } catch (_: Exception) { /* defaults */ }
        return port to token
    }

    companion object {
        const val EXTRA_TASK_ID = "taskId"
        const val EXTRA_AGENT_NAME = "agentName"
        const val EXTRA_MODE = "mode"
        const val EXTRA_REASON = "reason"
        const val EXTRA_TAKE_OVER = "takeOver"
        /** Chat card status (`waiting` · `active` · …); `waiting` shows "Waiting for approval". */
        const val EXTRA_STATUS = "status"
        const val EXTRA_OWNER_BROWSE = "ownerBrowse"

        /** The owner's own browser in the shared `owner` Space (Settings › Browser). */
        fun ownerIntent(context: Context): Intent =
            Intent(context, BrowserActivity::class.java).putExtra(EXTRA_OWNER_BROWSE, true)

        /** Explicit intent for the live view; [mode] seeds the UI until the runtime confirms. */
        fun intent(
            context: Context,
            taskId: String,
            agentName: String? = null,
            mode: String? = null,
            reason: String? = null,
            takeOver: Boolean = false,
            status: String? = null,
        ): Intent =
            Intent(context, BrowserActivity::class.java)
                .putExtra(EXTRA_TASK_ID, taskId)
                .apply {
                    agentName?.let { putExtra(EXTRA_AGENT_NAME, it) }
                    status?.let { putExtra(EXTRA_STATUS, it) }
                    mode?.let { putExtra(EXTRA_MODE, it) }
                    reason?.let { putExtra(EXTRA_REASON, it) }
                    if (takeOver) putExtra(EXTRA_TAKE_OVER, true)
                }

        /** Task id from the extra or `pocketagents://browser/<taskId>`. */
        fun taskIdFrom(intent: Intent?): String? {
            intent ?: return null
            intent.getStringExtra(EXTRA_TASK_ID)?.takeIf { it.isNotBlank() }?.let { return it }
            return taskIdFromUri(intent.data)
        }

        fun taskIdFromUri(uri: Uri?): String? {
            if (uri == null || uri.scheme != "pocketagents" || uri.host != "browser") return null
            return uri.lastPathSegment?.takeIf { it.isNotBlank() }
        }
    }
}

/** When the live view should look for the task's page again after finding none (pure, unit-tested). */
object LiveViewAttach {
    /** A page now exists (URL or load progress reported) and the task is still open. */
    fun shouldRetry(state: LiveTaskState): Boolean =
        state.mode != "CLOSED" && (state.url != null || state.loadProgress != null)
}

/** `browser.mode` payloads sent by the live view (pure, unit-tested). */
object LiveViewFrames {
    const val NOTE_MAX = 200

    fun mode(taskId: String, mode: String, reason: String, note: String? = null, at: Long = System.currentTimeMillis()): JSONObject =
        JSONObject()
            .put("taskId", taskId)
            .put("mode", mode)
            .put("reason", reason)
            .put("at", at)
            .apply { note?.trim()?.takeIf { it.isNotEmpty() }?.let { put("note", it.take(NOTE_MAX)) } }
}
