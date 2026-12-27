package com.pocketagents.ui.settings.capabilities

import android.content.ActivityNotFoundException
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.browser.customtabs.CustomTabsIntent
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.readBridgeConfig
import com.pocketagents.ui.runOnMainThread
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Hands the MCP OAuth redirect (`pocketagents://mcp/oauth/callback?...`) to the runtime
 * (roadmap R3). The runtime owns the sign-in: it checks the state, exchanges the code and
 * stores the tokens. This side only carries the redirect across on a short-lived bridge
 * session of its own, so the sign-in finishes whichever screen is open, and keeps the
 * outcome until a screen shows it. The redirect is never logged or stored here.
 */
object McpOAuthRelay {
    const val REDIRECT_SCHEME = "pocketagents"
    const val REDIRECT_HOST = "mcp"
    const val REDIRECT_PATH = "/oauth/callback"

    data class Result(val ok: Boolean, val serverId: String?, val error: String?)

    private val _result = MutableStateFlow<Result?>(null)
    val result: StateFlow<Result?> = _result.asStateFlow()

    private val io by lazy { Executors.newSingleThreadExecutor { r -> Thread(r, "mcp-oauth-relay").apply { isDaemon = true } } }

    fun isRedirect(uri: Uri?): Boolean =
        uri != null && uri.scheme == REDIRECT_SCHEME && uri.host == REDIRECT_HOST && uri.encodedPath == REDIRECT_PATH

    /** The screen showed the outcome. */
    fun consume() {
        _result.value = null
    }

    fun deliver(context: Context, redirect: String) {
        val app = context.applicationContext
        io.execute {
            val (port, token) = readBridgeConfig(app)
            runOnMainThread {
                deliver(BridgeClient("ws://$BRIDGE_HOST:$port", token), redirect) { delayMs, task ->
                    Handler(Looper.getMainLooper()).postDelayed(task, delayMs)
                }
            }
        }
    }

    internal fun deliver(
        transport: BridgeTransport,
        redirect: String,
        timeoutMs: Long = 45_000,
        schedule: (Long, () -> Unit) -> Unit,
    ) {
        val done = AtomicBoolean(false)
        fun finish(result: Result) {
            if (!done.compareAndSet(false, true)) return
            _result.value = result
            transport.disconnect()
        }
        transport.onReady = { transport.send("mcp.oauth.callback", JSONObject().put("url", redirect)) }
        transport.onMessage = { type, payload, _ ->
            if (type == "mcp.oauth.completed") {
                finish(Result(payload.optBoolean("ok", false), payload.optStringOrNull("serverId"), payload.optStringOrNull("error")))
            }
        }
        transport.onError = { _, _, retryable -> if (!retryable) finish(Result(false, null, UNREACHABLE)) }
        transport.onDisconnected = { finish(Result(false, null, UNREACHABLE)) }
        schedule(timeoutMs) { finish(Result(false, null, UNREACHABLE)) }
        transport.connect()
    }

    const val UNREACHABLE = "MCP_OAUTH_RUNTIME_UNREACHABLE"
}

/**
 * Open the provider's sign-in page in a Custom Tab (the user's browser, with its saved
 * sign-ins; this app never sees the password). Only HTTPS pages are opened.
 */
fun openMcpSignIn(context: Context, url: String): Boolean {
    val uri = runCatching { Uri.parse(url) }.getOrNull()
    if (uri == null || uri.scheme != "https" || uri.host.isNullOrBlank()) return false
    return try {
        CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(context, uri)
        true
    } catch (_: ActivityNotFoundException) {
        false
    }
}
