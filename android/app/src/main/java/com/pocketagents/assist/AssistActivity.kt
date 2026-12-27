package com.pocketagents.assist

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.pocketagents.MainActivity
import com.pocketagents.R
import com.pocketagents.ui.assist.AssistSheet
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemePrefsStore

/**
 * The writing-assist sheet over another app (AGENTS.md §3 exception, like BrowserActivity:
 * it must show on top of whatever app the owner is typing in). Reached two ways:
 *  - the text selection menu (ACTION_PROCESS_TEXT via [WritingAssistPrefs.MENU_ALIAS]); the
 *    result goes back as the activity result and the app replaces the selection itself;
 *  - the floating button ([ACTION_FIELD]); the result is written by [WritingAssistService].
 */
class AssistActivity : ComponentActivity() {
    private lateinit var prefs: WritingAssistPrefs
    private lateinit var client: AssistClient
    private val state = AssistState()
    private var requestId: String? = null
    private var fromField = false
    private var readOnly = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        prefs = WritingAssistPrefs(this)
        // Only our own launch (the floating button) may use the field path, never the exported menu alias.
        fromField = intent?.action == ACTION_FIELD && intent?.component?.className == AssistActivity::class.java.name
        val original = if (fromField) AssistTarget.text else intent?.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.toString().orEmpty()
        readOnly = !fromField && intent?.getBooleanExtra(Intent.EXTRA_PROCESS_TEXT_READONLY, false) == true
        state.original = original
        state.modelLabel = prefs.modelLabel
        state.canReplace = !readOnly
        state.fromField = fromField
        state.action = prefs.lastAction
        state.tone = prefs.lastTone

        client = AssistClient(this)
        client.listener = object : AssistClient.Listener {
            override fun onWaking() { state.waking = true }
            override fun onDelta(requestId: String, delta: String) {
                if (requestId != this@AssistActivity.requestId) return
                state.waking = false
                state.result += delta
            }
            override fun onDone(requestId: String, ok: Boolean, errorCode: String?, errorMessage: String?, truncated: Boolean, provider: String?, model: String?) {
                if (requestId != this@AssistActivity.requestId) return
                state.waking = false
                state.streaming = false
                state.truncated = truncated
                if (!ok && errorCode != "CANCELLED") state.error = errorMessage ?: getString(R.string.writing_assist_failed)
                if (!ok && errorCode == "MODEL_NOT_SET") state.needsSetup = true
            }
        }

        val theme = ThemePrefsStore(this).load()
        setContent {
            PaTheme(accentId = theme.accentId, mode = theme.mode) {
                AssistSheet(
                    state = state,
                    onRun = ::run,
                    onStop = { requestId?.let(client::cancel) },
                    onReplace = ::replace,
                    onCopy = ::copy,
                    onHideInApp = ::hideInApp,
                    onOpenSettings = ::openSettings,
                    onDismiss = ::finish,
                )
            }
        }

        when {
            original.isBlank() -> state.error = getString(R.string.writing_assist_empty_field)
            !prefs.enabled || prefs.modelLabel == null -> state.needsSetup = true
            // Opened from the menu (or by another app through it): rewrite at once only for normal-length
            // text, so nothing can quietly spend the owner's model quota on long inputs.
            fromField || original.length <= AUTO_RUN_MAX_CHARS -> run(state.action, state.tone)
        }
    }

    private fun run(action: String, tone: String?) {
        requestId?.let(client::cancel)
        state.action = action
        state.tone = tone
        state.result = ""
        state.error = null
        state.truncated = false
        state.showOriginal = false
        state.streaming = true
        prefs.lastAction = action
        prefs.lastTone = tone
        requestId = client.rewrite(action, state.original, tone)
    }

    private fun replace() {
        val text = state.result.trim()
        if (text.isBlank() || state.streaming) return
        if (fromField) {
            AssistTarget.replaceAfterClose(text)
            finish()
        } else {
            setResult(Activity.RESULT_OK, Intent().putExtra(Intent.EXTRA_PROCESS_TEXT, text))
            finish()
        }
    }

    private fun copy() {
        getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("PocketAgents", state.result).apply {
            description.extras = android.os.PersistableBundle().apply { putBoolean(android.content.ClipDescription.EXTRA_IS_SENSITIVE, true) }
        })
        Toast.makeText(this, R.string.writing_assist_copied, Toast.LENGTH_SHORT).show()
        finish()
    }

    private fun hideInApp() {
        if (AssistTarget.packageName.isNotBlank()) prefs.hide(AssistTarget.packageName)
        Toast.makeText(this, R.string.writing_assist_hidden_in_app, Toast.LENGTH_LONG).show()
        finish()
    }

    private fun openSettings() {
        com.pocketagents.ui.nav.SettingsDeepLink.page = "assist"
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        finish()
    }

    override fun onDestroy() {
        if (isFinishing) {
            requestId?.let { if (state.streaming) client.cancel(it) }
            if (fromField && !state.replaced) AssistTarget.clear()
        }
        client.close()
        super.onDestroy()
    }

    companion object {
        const val ACTION_FIELD = "com.pocketagents.assist.FIELD"
        private const val AUTO_RUN_MAX_CHARS = 2_000
    }
}

/** Observable sheet state (Compose snapshot state, main thread only). */
class AssistState {
    var original by mutableStateOf("")
    var result by mutableStateOf("")
    var action by mutableStateOf("improve")
    var tone by mutableStateOf<String?>(null)
    var streaming by mutableStateOf(false)
    var waking by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)
    var truncated by mutableStateOf(false)
    var showOriginal by mutableStateOf(false)
    var modelLabel by mutableStateOf<String?>(null)
    var canReplace by mutableStateOf(true)
    var fromField by mutableStateOf(false)
    var needsSetup by mutableStateOf(false)
    var replaced = false
}
