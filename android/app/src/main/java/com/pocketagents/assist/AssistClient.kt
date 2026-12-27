package com.pocketagents.assist

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.supervisor.SupervisorService
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.readBridgeConfig
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executors

/**
 * One loopback connection to the runtime for writing assist (Settings test and the assist
 * sheet). If the runtime is asleep it sends the supervisor a wake and keeps retrying for up to
 * [WAKE_TIMEOUT_MS]. Callbacks run on the main thread. Text is never logged.
 */
class AssistClient(private val context: Context) {
    interface Listener {
        fun onWaking() {}
        fun onDelta(requestId: String, delta: String)
        fun onDone(requestId: String, ok: Boolean, errorCode: String?, errorMessage: String?, truncated: Boolean, provider: String?, model: String?)
    }

    var listener: Listener? = null
    var onFrame: ((type: String, payload: JSONObject) -> Unit)? = null

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private var client: BridgeClient? = null
    private var connected = false
    private var closed = false
    private val queue = ArrayDeque<Pair<String, JSONObject>>()
    private var wakeSentAt = 0L
    private var firstAttemptAt = 0L

    fun send(type: String, payload: JSONObject) {
        main.post {
            if (closed) return@post
            val c = client
            if (connected && c != null) c.send(type, payload) else { queue.addLast(type to payload); ensureConnected() }
        }
    }

    /** Starts a rewrite; returns its request id. [model] overrides the saved choice (Test and use). */
    fun rewrite(action: String, text: String, tone: String?, model: JSONObject? = null): String {
        val id = UUID.randomUUID().toString()
        send("writing_assist", JSONObject().put("requestId", id).put("action", action).put("text", text)
            .apply { tone?.let { put("tone", it) }; model?.let { put("model", it) } })
        return id
    }

    fun cancel(requestId: String) = send("writing_assist.cancel", JSONObject().put("requestId", requestId))

    fun close() {
        main.post {
            closed = true
            queue.clear()
            client?.disconnect()
            client = null
            io.shutdown()
        }
    }

    private fun ensureConnected() {
        if (client != null || closed) return
        if (firstAttemptAt == 0L) firstAttemptAt = System.currentTimeMillis()
        io.execute {
            val (port, token) = readBridgeConfig(context)
            main.post {
                if (closed || client != null) return@post
                val c = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                client = c
                c.onReady = { main.post { connected = true; while (queue.isNotEmpty()) { val (t, p) = queue.removeFirst(); c.send(t, p) } } }
                c.onMessage = { type, payload, _ -> main.post { handle(type, payload) } }
                c.onError = { _, _, _ -> }
                c.onDisconnected = { main.post { onLost(c) } }
                c.connect()
            }
        }
    }

    private fun onLost(c: BridgeClient) {
        if (client !== c) return
        connected = false
        client = null
        c.disconnect()
        if (closed || queue.isEmpty()) return
        val now = System.currentTimeMillis()
        if (now - firstAttemptAt > WAKE_TIMEOUT_MS) {
            val pending = queue.toList()
            queue.clear()
            pending.filter { it.first == "writing_assist" }.forEach { (_, p) ->
                listener?.onDone(p.optString("requestId"), false, "RUNTIME_ASLEEP", "PocketAgents could not wake up. Open the app and try again.", false, null, null)
            }
            return
        }
        if (now - wakeSentAt > 20_000) {
            wakeSentAt = now
            listener?.onWaking()
            try {
                context.startForegroundService(Intent(context, SupervisorService::class.java).setAction(SupervisorService.ACTION_WAKE))
            } catch (_: Exception) { /* the supervisor is not reachable: the timeout reports it */ }
        }
        main.postDelayed({ ensureConnected() }, RETRY_MS)
    }

    private fun handle(type: String, payload: JSONObject) {
        onFrame?.invoke(type, payload)
        val id = payload.optString("requestId")
        when (type) {
            "assist.delta" -> listener?.onDelta(id, payload.optString("delta"))
            "assist.done" -> {
                val error = payload.optJSONObject("error")
                listener?.onDone(
                    id, payload.optString("status") == "completed", error?.optString("code"), error?.optString("message"),
                    payload.optBoolean("truncated", false), payload.optString("provider").ifBlank { null }, payload.optString("model").ifBlank { null },
                )
            }
        }
    }

    companion object {
        const val WAKE_TIMEOUT_MS = 45_000L
        private const val RETRY_MS = 1_500L
    }
}
