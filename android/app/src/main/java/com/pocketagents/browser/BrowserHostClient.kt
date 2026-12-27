package com.pocketagents.browser

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.RemoteException
import org.json.JSONObject

/** Transport to the `:browser` host. Callbacks must arrive on the client's thread. */
interface BrowserHostChannel {
    fun connect(onConnected: () -> Unit, onDisconnected: () -> Unit, onResult: (String) -> Unit, onSettingsResponse: (String) -> Unit)
    /** Returns false when the host is gone; the caller treats that as a disconnect. */
    fun send(actionJson: String): Boolean
    fun sendTaskScope(taskId: String, taskScopeJson: String): Boolean
    fun sendSettings(settingsJson: String): Boolean
    fun disconnect()
}

/** Delayed work on the client's thread; returns a handle that cancels it. */
fun interface DelayScheduler {
    fun schedule(delayMs: Long, block: () -> Unit): () -> Unit
}

/**
 * Supervisor-side [BrowserExecutor] that runs actions in the `:browser` process.
 *
 * Binds on demand, queues actions while binding, enforces a per-action deadline,
 * fails in-flight actions when the host dies, and unbinds after [idleMs] with
 * nothing pending and no task open so the WebView process exits. An open task
 * (e.g. waiting for the owner to log in) keeps the process — and its page and
 * session — alive up to [openTaskIdleMs] without traffic. Single-threaded: call from the
 * supervisor's main thread only.
 */
class BrowserHostClient(
    private val channel: BrowserHostChannel,
    private val scheduler: DelayScheduler,
    private val idleMs: Long = DEFAULT_IDLE_MS,
    private val openTaskIdleMs: Long = OPEN_TASK_IDLE_MS,
    private val settingsTimeoutMs: Long = SETTINGS_TIMEOUT_MS,
) : BrowserExecutor {

    private enum class State { DISCONNECTED, CONNECTING, CONNECTED }

    private class Pending(val callback: ResultCallback, val cancelTimeout: () -> Unit)
    private class PendingSettings(val onFailure: (String) -> Unit, val cancelTimeout: () -> Unit)

    private var state = State.DISCONNECTED
    private val pending = LinkedHashMap<String, Pending>()
    private val outbox = ArrayDeque<String>()
    /** Settings/capability requests awaiting a reply, keyed by request id. */
    private val pendingSettings = LinkedHashMap<String, PendingSettings>()
    private val settingsOutbox = ArrayDeque<String>()
    private var settingsSeq = 0L
    /** Tasks opened through this client and not yet closed. */
    private val openTasks = HashSet<String>()
    private val actionKinds = HashMap<String, Pair<String, String?>>()
    private var cancelIdle: (() -> Unit)? = null
    private var settingsResponseHandler: ((String) -> Unit)? = null

    val isConnected: Boolean get() = state == State.CONNECTED
    val pendingCount: Int get() = pending.size
    val pendingSettingsCount: Int get() = pendingSettings.size

    fun setSettingsResponseHandler(handler: (String) -> Unit) {
        settingsResponseHandler = handler
    }

    override fun execute(action: BrowserAction, callback: ResultCallback) {
        cancelIdle?.invoke()
        cancelIdle = null
        val actionId = action.actionId
        actionKinds[actionId] = action.action to action.taskId
        if (action.action == BrowserActionKinds.CLOSE) action.taskId?.let { openTasks.remove(it) }
        // Host-side work has its own deadline; this one also covers binding and IPC.
        val cancelTimeout = scheduler.schedule(action.timeoutMs + IPC_GRACE_MS) {
            complete(BrowserFrames.error(actionId, "TIMEOUT", status = "timeout"))
        }
        pending[actionId] = Pending(callback, cancelTimeout)
        val json = BrowserFrames.actionToJson(action).toString()
        when (state) {
            State.CONNECTED -> if (!channel.send(json)) onHostLost()
            State.CONNECTING -> outbox.addLast(json)
            State.DISCONNECTED -> {
                outbox.addLast(json)
                state = State.CONNECTING
                channel.connect(::onConnected, ::onHostLost, ::onResult, ::onSettingsResponse)
            }
        }
    }

    /** Stop immediately (supervisor shutdown): fail pending work and unbind. */
    fun shutdown() {
        failAll("BROWSER_CLOSED")
        settingsOutbox.clear()
        failAllSettings("BROWSER_CLOSED")
        cancelIdle?.invoke()
        cancelIdle = null
        if (state != State.DISCONNECTED) channel.disconnect()
        state = State.DISCONNECTED
    }

    fun sendTaskScope(taskId: String, taskScopeJson: String): Boolean {
        return if (state == State.CONNECTED) {
            channel.sendTaskScope(taskId, taskScopeJson)
        } else {
            false
        }
    }

    /**
     * Send a settings/capability request to `:browser`, binding the host on demand
     * (the host is normally unbound while idle). [onFailure] runs exactly once with
     * `TIMEOUT`, `BROWSER_HOST_GONE` or `BROWSER_CLOSED` when no reply arrives within
     * [settingsTimeoutMs]; a reply whose `id` matches [requestId] settles it.
     */
    fun requestSettings(requestId: String, settingsJson: String, onFailure: (String) -> Unit) {
        cancelIdle?.invoke()
        cancelIdle = null
        val key = requestId.ifBlank { "settings-${++settingsSeq}" }
        pendingSettings.remove(key)?.cancelTimeout?.invoke()
        val cancelTimeout = scheduler.schedule(settingsTimeoutMs) {
            pendingSettings.remove(key)?.let { entry ->
                // A bind that has not completed by now is stuck; drop it so a retry rebinds
                // instead of queueing behind it forever (only when no action is waiting on it).
                if (state == State.CONNECTING && pending.isEmpty() && pendingSettings.isEmpty()) {
                    state = State.DISCONNECTED
                    outbox.clear()
                    settingsOutbox.clear()
                    channel.disconnect()
                }
                entry.onFailure("TIMEOUT")
                armIdleIfQuiet()
            }
        }
        pendingSettings[key] = PendingSettings(onFailure, cancelTimeout)
        when (state) {
            State.CONNECTED -> if (!channel.sendSettings(settingsJson)) onHostLost()
            State.CONNECTING -> settingsOutbox.addLast(settingsJson)
            State.DISCONNECTED -> {
                settingsOutbox.addLast(settingsJson)
                state = State.CONNECTING
                channel.connect(::onConnected, ::onHostLost, ::onResult, ::onSettingsResponse)
            }
        }
    }

    private fun onConnected() {
        if (state != State.CONNECTING) return
        state = State.CONNECTED
        while (outbox.isNotEmpty()) {
            if (!channel.send(outbox.removeFirst())) {
                onHostLost()
                return
            }
        }
        while (settingsOutbox.isNotEmpty()) {
            if (!channel.sendSettings(settingsOutbox.removeFirst())) {
                onHostLost()
                return
            }
        }
        armIdleIfQuiet()
    }

    private fun onResult(raw: String) {
        val result = try {
            BrowserFrames.resultFromJson(JSONObject(raw))
        } catch (_: Exception) {
            return
        }
        complete(result)
    }

    private fun onSettingsResponse(raw: String) {
        val id = runCatching { JSONObject(raw).optString("id") }.getOrNull().orEmpty()
        pendingSettings.remove(id)?.cancelTimeout?.invoke()
        settingsResponseHandler?.invoke(raw)
        armIdleIfQuiet()
    }

    private fun onHostLost() {
        if (state == State.DISCONNECTED) return
        state = State.DISCONNECTED
        outbox.clear()
        settingsOutbox.clear()
        failAll("BROWSER_HOST_GONE")
        failAllSettings("BROWSER_HOST_GONE")
        openTasks.clear()
        cancelIdle?.invoke()
        cancelIdle = null
        channel.disconnect()
    }

    private fun complete(result: BrowserResult) {
        val entry = pending.remove(result.actionId) ?: return
        val (kind, taskId) = actionKinds.remove(result.actionId) ?: (null to null)
        if (kind == BrowserActionKinds.OPEN && result.ok && taskId != null) openTasks.add(taskId)
        entry.cancelTimeout()
        entry.callback(result)
        armIdleIfQuiet()
    }

    private fun failAll(code: String) {
        val entries = pending.toList()
        pending.clear()
        actionKinds.clear()
        for ((actionId, entry) in entries) {
            entry.cancelTimeout()
            entry.callback(BrowserFrames.error(actionId, code))
        }
    }

    private fun failAllSettings(code: String) {
        val entries = pendingSettings.values.toList()
        pendingSettings.clear()
        for (entry in entries) {
            entry.cancelTimeout()
            entry.onFailure(code)
        }
    }

    private fun armIdleIfQuiet() {
        if (pending.isNotEmpty() || pendingSettings.isNotEmpty() || state != State.CONNECTED || cancelIdle != null) return
        cancelIdle = scheduler.schedule(if (openTasks.isEmpty()) idleMs else openTaskIdleMs) {
            cancelIdle = null
            if (pending.isEmpty() && pendingSettings.isEmpty() && state == State.CONNECTED) {
                state = State.DISCONNECTED
                openTasks.clear()
                channel.disconnect()
            }
        }
    }

    companion object {
        const val DEFAULT_IDLE_MS = 120_000L
        /** Longer than the runtime's 15 min owner-takeover wait. */
        const val OPEN_TASK_IDLE_MS = 20 * 60_000L
        private const val IPC_GRACE_MS = 5_000L
        /** Covers binding `:browser` (WebView process start) plus the settings reply. */
        const val SETTINGS_TIMEOUT_MS = 10_000L
    }
}

/** [DelayScheduler] backed by a main-thread [Handler]. */
class HandlerDelayScheduler(private val handler: Handler) : DelayScheduler {
    override fun schedule(delayMs: Long, block: () -> Unit): () -> Unit {
        val runnable = Runnable(block)
        handler.postDelayed(runnable, delayMs)
        return { handler.removeCallbacks(runnable) }
    }
}

/** Binds [BrowserHostService] and speaks [BrowserHostProtocol] over Messenger. */
class MessengerBrowserHostChannel(private val context: Context) : BrowserHostChannel {

    /** `browser.event` JSON raised in `:browser` (MSG_EVENT), delivered on the main thread. */
    var onEvent: ((String) -> Unit)? = null

    private val main = Handler(Looper.getMainLooper())
    private var service: Messenger? = null
    private var connection: ServiceConnection? = null
    private var deathRecipient: IBinder.DeathRecipient? = null
    private var replyTo: Messenger? = null

    override fun connect(onConnected: () -> Unit, onDisconnected: () -> Unit, onResult: (String) -> Unit, onSettingsResponse: (String) -> Unit) {
        replyTo = Messenger(Handler(Looper.getMainLooper()) { msg ->
            if (msg.what == BrowserHostProtocol.MSG_RESULT) {
                msg.data?.getString(BrowserHostProtocol.KEY_JSON)?.let(onResult)
            } else if (msg.what == BrowserHostProtocol.MSG_SETTINGS) {
                msg.data?.getString(BrowserHostProtocol.KEY_JSON)?.let(onSettingsResponse)
            } else if (msg.what == BrowserHostProtocol.MSG_EVENT) {
                msg.data?.getString(BrowserHostProtocol.KEY_JSON)?.let { onEvent?.invoke(it) }
            }
            true
        })
        val conn = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                val recipient = IBinder.DeathRecipient { main.post(onDisconnected) }
                try {
                    binder.linkToDeath(recipient, 0)
                } catch (_: RemoteException) {
                    onDisconnected()
                    return
                }
                deathRecipient = recipient
                service = Messenger(binder)
                onConnected()
            }

            override fun onServiceDisconnected(name: ComponentName) {
                service = null
                onDisconnected()
            }

            override fun onBindingDied(name: ComponentName) {
                service = null
                onDisconnected()
            }
        }
        connection = conn
        val bound = context.bindService(
            Intent(context, BrowserHostService::class.java),
            conn,
            Context.BIND_AUTO_CREATE,
        )
        if (!bound) {
            connection = null
            main.post(onDisconnected)
        }
    }

    override fun send(actionJson: String): Boolean {
        val target = service ?: return false
        val message = Message.obtain(null, BrowserHostProtocol.MSG_EXECUTE).apply {
            data = Bundle().apply { putString(BrowserHostProtocol.KEY_JSON, actionJson) }
            replyTo = this@MessengerBrowserHostChannel.replyTo
        }
        return try {
            target.send(message)
            true
        } catch (_: RemoteException) {
            false
        }
    }

    override fun sendTaskScope(taskId: String, taskScopeJson: String): Boolean {
        val target = service ?: return false
        val message = Message.obtain(null, BrowserHostProtocol.MSG_TASK_SCOPE).apply {
            data = Bundle().apply { putString(BrowserHostProtocol.KEY_JSON, taskScopeJson) }
        }
        return try {
            target.send(message)
            true
        } catch (_: RemoteException) {
            false
        }
    }

    override fun sendSettings(settingsJson: String): Boolean {
        val target = service ?: return false
        val message = Message.obtain(null, BrowserHostProtocol.MSG_SETTINGS).apply {
            data = Bundle().apply { putString(BrowserHostProtocol.KEY_JSON, settingsJson) }
            // :browser replies through this messenger; without it the reply is impossible.
            replyTo = this@MessengerBrowserHostChannel.replyTo
        }
        return try {
            target.send(message)
            true
        } catch (_: RemoteException) {
            false
        }
    }

    override fun disconnect() {
        service?.binder?.let { binder -> deathRecipient?.let { binder.unlinkToDeath(it, 0) } }
        deathRecipient = null
        service = null
        connection?.let {
            try {
                context.unbindService(it)
            } catch (_: IllegalArgumentException) {
                // already unbound
            }
        }
        connection = null
        replyTo = null
    }
}
