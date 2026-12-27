package com.pocketagents.ui

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.security.AndroidProviderCredentialStore
import com.pocketagents.supervisor.SupervisorService
import com.pocketagents.ui.attach.AttachFormat
import com.pocketagents.ui.attach.ComposerAttachment
import org.json.JSONObject
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

private const val TIMESTAMP_PATTERN = "HH:mm"

private const val TAG = "ChatViewModel"

/**
 * Lifecycle-aware chat client for the embedded Node runtime.
 *
 * Owns a single OkHttp [BridgeClient] connection to the loopback WebSocket bridge
 * (`ws://127.0.0.1:<port>`), performs the `hello`/`ready` handshake, and translates
 * inbound bridge frames into [ChatUiState] mutations observed by [ChatScreen].
 *
 * Threading: all bridge callbacks and UI state mutations are marshaled onto the main
 * thread via [runOnMain]; all blocking file I/O (reading `bridge_auth.json`) runs on
 * background executor threads, never on the main dispatcher (AGENTS.md:21). On a plain
 * JVM (unit tests, no main Looper) [runOnMain] runs synchronously so tests are not
 * coupled to Android's Looper, and background IO uses plain [java.util.concurrent]
 * executors (not Android-only [HandlerThread]) so tests run unmocked.
 *
 * The class depends on [Context] only to read the persisted bridge token and to wake
 * the supervisor, so it is unit-testable on a plain JVM.
 */
class ChatViewModel private constructor(
    /** Bridge client to use; recreated on reconnect so a fresh token is picked up. Null when [create] is used (config loaded lazily in [connect]). */
    private var bridgeClient: BridgeClient?,
    /** Stable client-chosen session id; sent with every chat.send and chat.resync. Adopted from the bridge on project switch. */
    var sessionId: String,
    /** Bridge URL used for logging/diagnostics. */
    private val url: String,
    /** Callback to wake the supervisor (and thus the runtime) before sending. */
    private val onWake: () -> Unit,
    /** App context used to re-read `bridge_auth.json` on reconnect (may be null in tests). */
    private val context: Context?,
    /** Persists per-project chat preferences (last agent, last session). */
    private val chatPrefs: ChatPrefs,
) {
    val bridgeClientRef: BridgeClient?
        get() = bridgeClient
    private val timestampFormat = SimpleDateFormat(TIMESTAMP_PATTERN, Locale.US)

    private var _uiState = ChatUiState()
    /** Current chat UI state; observers are notified on every mutation. */
    val uiState: ChatUiState
        get() = _uiState

    private val observers = mutableListOf<(ChatUiState) -> Unit>()

    /** Id of the agent message currently being streamed, or null when idle. */
    private var streamingMessageId: String? = null

    /** Tracks an in-flight project switch so it can be rolled back on failure. */
    private var pendingSwitchProjectId: String? = null
    private var pendingUsageSessionId: String? = null
    private var usageSessionSelection: Triple<String, String, String>? = null
    private var previousActiveProjectId: String = ""
    private var previousDraft: String = ""

    /** Composer draft text, hoisted into the ViewModel so it survives tab switches (exposed via ChatUiState.draft). */
    var selectedAgentId: String = DEFAULT_AGENT_ID
        private set

    /** Pending approval decision awaiting runtime acknowledgment (approvalId, decision, eventId). */
    private val pendingDecisions = mutableMapOf<String, Triple<String, String, String>>()

    /** True while a reconnect attempt is in flight (avoids reconnect loops). */
    private var reconnecting = false

    /** Background executor for blocking config file reads (never the main thread). */
    private val configIoExecutor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    /** Background scheduler for delayed reconnect (allows cancellation on [disconnect]). */
    private val reconnectScheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    /** Pending delayed reconnect future, so [disconnect] can cancel it. */
    private var pendingReconnectFuture: java.util.concurrent.ScheduledFuture<*>? = null

    /** Outbound chat.send that couldn't be delivered because the bridge wasn't connected yet. */
    private val pendingChatSends = mutableListOf<QueuedSend>()

    /** A send made while disconnected; delivered once to the project and session it was written in. */
    private data class QueuedSend(val agentId: String, val sessionId: String, val content: String, val projectId: String, val clientMessageId: String,
        val attachments: List<ComposerAttachment> = emptyList(), val model: String? = null, val skill: String? = null)
    private var disposed = false
    private var queuedWakeNotice = false
    private var sessionCreationGeneration = 0L
    private var retryTurn: Pair<String, String>? = null
    /** Files of the turn [retryTurn] holds, so a retry sends them again. */
    private var retryAttachments: List<ComposerAttachment> = emptyList()
    private fun threadKey() = "${uiState.activeProjectId}/$selectedAgentId/$sessionId"
    private var sessionCredentials: Map<String, String> = emptyMap()
    private val awaitingSessions = mutableMapOf<String, Long>()
    /** Chats with a turn running (sessionId to agentId and the time of its last frame), for the R5 status. */
    private val workingTurns = mutableMapOf<String, Pair<String, Long>>()
    private var scheduleTitles: Map<String, String> = emptyMap()

    /**
     * A history rebuild names the turn's message after its first persisted row, while the
     * runtime keeps streaming under the live assistant id. The first unknown live id that
     * arrives while the rebuilt tail message is still the thread's tail continues that
     * message (same fold rule as history), so a reconnect mid-turn never splits one turn
     * into two messages.
     */
    private var resumableHistoryMessageId: String? = null
    private val liveMessageAliases = mutableMapOf<String, String>()

    /**
     * Runs [block] on the main thread. On Android this posts to the main Looper; on a
     * plain JVM (no main Looper) it runs synchronously so unit tests are not coupled to
     * Android's Looper.
     */
    private fun runOnMain(block: () -> Unit) {
        try {
            val mainLooper = Looper.getMainLooper()
            if (Looper.myLooper() == mainLooper) {
                block()
            } else {
                Handler(mainLooper).post(block)
            }
        } catch (_: Exception) {
            // No main Looper (plain JVM test): run synchronously.
            block()
        }
    }

    /**
     * Register a listener invoked with the current state immediately and on every
     * subsequent mutation. Intended for Compose (`mutableStateOf` bridge) and tests.
     */
    fun observeState(listener: (ChatUiState) -> Unit) {
        runOnMain {
            observers.add(listener)
            listener(_uiState)
        }
    }

    private fun updateSync(fn: (ChatUiState) -> ChatUiState) {
        _uiState = fn(_uiState)
        val snapshot = _uiState
        observers.forEach { it(snapshot) }
    }

    private fun updateOnMain(fn: (ChatUiState) -> ChatUiState) {
        runOnMain { updateSync(fn) }
    }

    /** Current wall-clock timestamp rendered in message headers. */
    private fun nowTimestamp(): String = timestampFormat.format(Date())

    /**
     * Open the WebSocket connection and perform the `hello`/`ready` handshake.
     * A `chat.resync` is sent once `ready` arrives to rehydrate history.
     *
     * @param lifecycleOwner when provided, the connection is torn down on destroy.
     */
    fun connect(lifecycleOwner: LifecycleOwner? = null) {
        disposed = false
        lifecycleOwner?.lifecycle?.addObserver(object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) {
                disconnect()
            }

            override fun onStart(owner: LifecycleOwner) {
                runOnMain { if (!disposed) refreshOnForeground() }
            }
        })

        if (bridgeClient != null) {
            // Client already provided (tests / pre-configured): wire and connect directly.
            runOnMain {
                wireBridgeClient(bridgeClient!!)
                bridgeClient!!.connect()
            }
            return
        }

        // Load bridge config off the main thread, then (re)build the client on main.
        configIoExecutor.execute {
            val (port, token) = readConfig()
            val restoredKeys = runCatching { context?.let { AndroidProviderCredentialStore(it).loadAll() }.orEmpty() }.getOrDefault(emptyMap())
            runOnMain {
                val resolvedUrl = "ws://$BRIDGE_HOST:$port"
                sessionCredentials = restoredKeys
                bridgeClient = BridgeClient(resolvedUrl, token)
                wireBridgeClient(bridgeClient!!)
                bridgeClient!!.connect()
            }
        }
    }

    /** Wire callbacks onto a client; all callbacks are marshaled to the main thread. */
    private fun wireBridgeClient(client: BridgeClient) {
        // Only the current client drives the UI. A replaced client that is still closing (or
        // reconnecting on its own) must not mark the live turn interrupted, which offered a
        // Retry that sent the owner's message a second time.
        fun current() = client === bridgeClient
        client.onReady = { serverSeq ->
            runOnMain {
                if (!current()) return@runOnMain
                pendingReconnectFuture?.cancel(false)
                pendingReconnectFuture = null
                reconnecting = false
                Log.i(TAG, "connected to bridge $url")
                sessionCredentials.forEach { (provider, key) ->
                    client.send("secrets.set", JSONObject().put("name", "${provider}_api_key").put("value", key))
                }
                // A connection error with nothing to retry is moot once reconnected.
                updateSync { it.copy(lifecycle = "ACTIVE", bridgeConnected = true, connectFailures = 0,
                    responseError = if (it.responseError == CONNECTION_FAILED && !it.canRetry) null else it.responseError) }
                // Restore the selected project before resynchronizing so history
                // and queued messages target the correct project after a runtime
                // restart (the agent process fully exits on sleep, so the runtime
                // re-selects its newest project on boot).
                if (uiState.activeProjectId.isNotBlank()) {
                    bridgeClient?.send(
                        "projects.switch",
                        JSONObject().put("projectId", uiState.activeProjectId),
                    )
                    // sendResync is deferred to handleProjectsSwitched (ok branch)
                    // so history is read from the re-selected project's database.
                }
                // The catalogue selects an existing agent session before resync.
                // Resend any decision that was awaiting acknowledgment before disconnect.
                pendingDecisions.values.toList().forEach { (aid, decision, eventId) ->
                    client.send(
                        "approval.decide",
                        JSONObject().apply {
                            put("approvalId", aid)
                            put("decision", decision)
                            put("eventId", eventId)
                            decisionSelections[aid]?.let { put("selection", org.json.JSONArray(it)) }
                        },
                    )
                }
                // Advertise interest in the project catalogue so the switcher is
                // populated once the runtime is reachable.
                client.sendProjectsList()
                // Request agent list for the sidebar.
                client.sendAgentsList()
                client.send("approvals.list", JSONObject())
                client.send("usage.query", JSONObject().put("days", 1))
                client.send("health.query", JSONObject())
                // Home › Results: the project's latest scheduled runs.
                client.send("schedule.runs", JSONObject().put("limit", RECENT_RUNS))
                // Request session list for auto-resume.
                if (uiState.activeProjectId.isNotBlank()) {
                    val lastAgent = chatPrefs.getLastAgent(uiState.activeProjectId)
                    client.sendSessionsList(uiState.activeProjectId)
                }
            }
        }
        client.onAgentsList = { payload ->
            runOnMain {
                if (!current()) return@runOnMain
                val agents = mutableListOf<AgentItem>()
                val arr = payload.optJSONArray("agents")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val a = arr.optJSONObject(i) ?: continue
                        agents.add(
                            AgentItem(
                                id = a.optString("id", ""),
                                name = a.optString("name", ""),
                                description = a.optString("description", ""),
                                instructions = a.optString("instructions", ""),
                                configJson = a.optString("configJson", "{}"),
                                approvalMode = a.optString("approvalMode", "ask_first"),
                                enabled = a.optBoolean("enabled", true),
                            ),
                        )
                    }
                }
                updateSync { state -> state.copy(agents = agents) }
                // The selected agent may no longer exist (deleted, or the seeded default removed).
                if (agents.isNotEmpty() && agents.none { it.id == selectedAgentId }) setSelectedAgent(agents.first().id)
                // Initialize default starred agents if none set.
                val projectId = uiState.activeProjectId
                if (projectId.isNotBlank() && agents.isNotEmpty()) {
                    chatPrefs.initializeStarredAgents(projectId, agents.map { it.id })
                    updateSync { it.copy(starredAgentIds = chatPrefs.getStarredAgents(projectId)) }
                }
            }
        }
        client.onMessage = { type, payload, seq ->
            runOnMain { if (current()) handleIncomingFrame(type, payload) }
        }
        // `skills.list` goes to its own BridgeClient callback (the + sheet's "Use a skill").
        client.onSkillsList = { payload -> runOnMain { if (current()) handleIncomingFrame("skills.list", payload) } }
        client.onError = { code, message, retryable ->
            runOnMain {
                if (!current()) return@runOnMain
                // Only a turn in flight is affected; a failed (re)connect while idle stays silent.
                val interrupted = sessionId in awaitingSessions || uiState.isStreaming
                awaitingSessions.remove(sessionId)
                updateSync { it.copy(lifecycle = "ERROR", isCreatingSession = false, isCompacting = false, isAwaitingResponse = false, isStreaming = false,
                    chatStatus = null, stopRequested = false,
                    canRetry = interrupted && retryTurn?.first == threadKey(),
                    responseError = if (interrupted) CONNECTION_FAILED else it.responseError) }
                scheduleReconnect()
            }
        }
        client.onDisconnected = {
            runOnMain {
                if (!current()) return@runOnMain
                val queuedSessions = pendingChatSends.map { it.sessionId }.toSet()
                val interrupted = (sessionId in awaitingSessions && sessionId !in queuedSessions) || uiState.isStreaming
                awaitingSessions.keys.retainAll(queuedSessions)
                // Running turns go on in the runtime; their frames come back after the reconnect.
                workingTurns.keys.retainAll(queuedSessions)
                publishWorking()
                updateSync { it.copy(lifecycle = "ASLEEP", isCreatingSession = false, isCompacting = false, isStreaming = false,
                    chatStatus = null, stopRequested = false,
                    bridgeConnected = false, connectFailures = it.connectFailures + 1,
                    isAwaitingResponse = sessionId in awaitingSessions,
                    canRetry = interrupted && retryTurn?.first == threadKey(), responseError = if (interrupted) "The connection interrupted the response. Reconnect and retry." else it.responseError) }
                if (!disposed) scheduleReconnect()
            }
        }
    }

    /** Sessions whose last turn this client followed to its own chat.done (nothing to reload). */
    private val followedTurnSessions = mutableSetOf<String>()

    /**
     * A turn ended somewhere (another client such as the `pa` CLI, a job, or this app). Home
     * previews come from the sessions list, so refresh it; and a turn of the open chat that this
     * client did not follow live is read back from history, or it never appears here.
     */
    private fun handleTurnFinished(payload: JSONObject) {
        val projectId = uiState.activeProjectId
        val turnProject = payload.optString("projectId")
        if (projectId.isBlank() || (turnProject.isNotBlank() && turnProject != projectId)) return
        bridgeClient?.sendSessionsList(projectId)
        val finished = payload.optString("sessionId")
        val followed = followedTurnSessions.remove(finished)
        if (finished.isNotBlank() && finished == sessionId && !followed && streamingMessageId == null && sessionId !in awaitingSessions) sendResync()
    }

    /** Back in the foreground: re-read the open chat and the previews, which may have moved meanwhile. */
    private fun refreshOnForeground() {
        val client = bridgeClient?.takeIf { it.isConnected() } ?: return
        val projectId = uiState.activeProjectId.takeIf { it.isNotBlank() } ?: return
        client.sendSessionsList(projectId)
        if (streamingMessageId == null && sessionId !in awaitingSessions) sendResync()
    }

    private fun markWorking(session: String, agentId: String) {
        if (session.isBlank()) return
        workingTurns[session] = agentId to System.currentTimeMillis()
        publishWorking()
    }

    /** Follows turn frames for every chat, not just the open one, so Home can say who is working. */
    private fun trackWorkingTurns(type: String, payload: JSONObject) {
        // `turns.activity` (R4) lists every running turn, scheduled ones included: it replaces the guess.
        if (type == "turns.activity") {
            val turns = payload.optJSONArray("turns")
            // Kept until the next `turns.activity`, which the runtime sends on every change.
            val now = Long.MAX_VALUE
            workingTurns.clear()
            for (i in 0 until (turns?.length() ?: 0)) {
                val t = turns?.optJSONObject(i) ?: continue
                val sid = t.optString("sessionId"); val aid = t.optString("agentId")
                if (sid.isNotBlank() && aid.isNotBlank()) workingTurns[sid] = aid to now
            }
            publishWorking()
            return
        }
        val session = payload.optString("sessionId").ifBlank { if (type == "chat.done") sessionId else "" }
        if (session.isBlank()) return
        val agent = payload.optString("agentId").ifBlank { null }
            ?: workingTurns[session]?.first
            ?: uiState.sessions.firstOrNull { it.id == session }?.agentId
            ?: return
        when (type) {
            "chat.delta" -> markWorking(session, agent)
            "chat.status" -> if (payload.optString("status") == "idle") { workingTurns.remove(session); publishWorking() } else markWorking(session, agent)
            "chat.history" -> if (payload.optBoolean("active", false)) markWorking(session, agent) else if (workingTurns.remove(session) != null) publishWorking()
            "chat.done" -> if (workingTurns.remove(session) != null) publishWorking()
            "chat.cancelled" -> if (!payload.optBoolean("ok", false) && workingTurns.remove(session) != null) publishWorking()
        }
    }

    private fun publishWorking() {
        // A turn whose frames stopped long ago (a lost socket) must not read Working forever.
        val cutoff = System.currentTimeMillis() - WORKING_STALE_MS
        workingTurns.entries.removeAll { it.value.second < cutoff }
        val agents = workingTurns.values.map { it.first }.distinct()
        if (agents != uiState.workingAgentIds) updateSync { it.copy(workingAgentIds = agents) }
    }

    /** Cancel any pending delayed reconnect (prevents reconnecting a disposed model). */
    private fun cancelPendingReconnectLocked() {
        pendingReconnectFuture?.cancel(false)
        pendingReconnectFuture = null
        reconnecting = false
    }

    /** Re-read `bridge_auth.json` and reconnect with a fresh token. Config read runs off main thread. */
    private fun scheduleReconnect() {
        if (reconnecting || context == null || disposed) return
        reconnecting = true
        val future = reconnectScheduler.schedule({
            reconnecting = false
            try {
                val (port, token) = readConfig()
                val restoredKeys = runCatching { context?.let { AndroidProviderCredentialStore(it).loadAll() }.orEmpty() }.getOrDefault(emptyMap())
                runOnMain {
                    try {
                        if (disposed || bridgeClient?.isConnected() == true) return@runOnMain
                        retire(bridgeClient)
                        val fresh = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                        sessionCredentials = restoredKeys
                        bridgeClient = fresh
                        wireBridgeClient(fresh)
                        fresh.connect()
                    } catch (_: Exception) {
                        /* keep last known state; UI shows disconnected */
                    }
                }
            } catch (_: Exception) {
                /* keep last known state; UI shows disconnected */
            }
        }, 2000, TimeUnit.MILLISECONDS)
        pendingReconnectFuture = future
    }

    /** Detach and close a client that is being replaced, so it cannot reconnect or report on its own. */
    private fun retire(old: BridgeClient?) {
        old ?: return
        old.onReady = null; old.onMessage = null; old.onDisconnected = null; old.onError = null; old.onAgentsList = null
        runCatching { old.disconnect() }
    }

    /** Read the persisted runtime config (port + token), falling back to defaults. Runs off main thread. */
    private fun readConfig(): Pair<Int, String> {
        var port = DEFAULT_BRIDGE_PORT
        var token = DEFAULT_DEV_TOKEN
        context?.filesDir?.let { dir ->
            try {
                val json = JSONObject(File(dir, "bridge_auth.json").readText())
                port = json.optInt("port", DEFAULT_BRIDGE_PORT)
                token = json.optString("token", DEFAULT_DEV_TOKEN).takeIf { it.isNotEmpty() } ?: DEFAULT_DEV_TOKEN
            } catch (_: Exception) { /* defaults */ }
        }
        return port to token
    }

    /** Close the WebSocket, cancel pending reconnect work, shutdown executors, and reset connection state. */
    fun disconnect() {
        disposed = true
        bridgeClient?.disconnect()
        bridgeClient = null
        sessionCredentials = emptyMap()
        streamingMessageId = null
        cancelPendingReconnectLocked()
        awaitingSessions.clear()
        updateSync { it.copy(lifecycle = "ASLEEP", bridgeConnected = false, pendingApproval = null, isStreaming = false, isAwaitingResponse = false) }
    }

    /**
     * Owner pressed Retry on the connection banner: drop any pending back-off and
     * reconnect now with a freshly read port/token. No-op when already connected.
     */
    fun reconnectNow() {
        val appContext = context ?: return
        if (disposed || bridgeClient?.isConnected() == true) return
        cancelPendingReconnectLocked()
        reconnecting = true
        val future = reconnectScheduler.schedule({
            reconnecting = false
            val (port, token) = readConfig()
            val restoredKeys = runCatching { AndroidProviderCredentialStore(appContext).loadAll() }.getOrDefault(emptyMap())
            runOnMain {
                if (disposed || bridgeClient?.isConnected() == true) return@runOnMain
                runCatching {
                    retire(bridgeClient)
                    val fresh = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                    sessionCredentials = restoredKeys
                    bridgeClient = fresh
                    wireBridgeClient(fresh)
                    fresh.connect()
                }
            }
        }, 0, TimeUnit.MILLISECONDS)
        pendingReconnectFuture = future
    }

    /**
     * User tapped send: optimistically append a USER message and dispatch `chat.send`
     * with the authoritative [agentId] (the active agent's id, never hardcoded DEFAULT_AGENT_ID)
     * and the stable session id so the runtime can resume/re-sync this session.
     * Wakes the supervisor first so a sleeping runtime is brought back before sending.
     */
    fun onSend(text: String, agentId: String = selectedAgentId, attachments: List<ComposerAttachment> = emptyList()): Boolean {
        if ((text.isBlank() && attachments.isEmpty()) || uiState.isCreatingSession) return false
        if (agentId != selectedAgentId) setSelectedAgent(agentId)
        if (sessionId in awaitingSessions || uiState.isStreaming) return false
        awaitingSessions[sessionId] = System.currentTimeMillis()
        markWorking(sessionId, agentId)
        if (uiState.lifecycle in listOf("ASLEEP", "SLEEPING") || bridgeClient?.isConnected() != true) queuedWakeNotice = true
        updateSync { state ->
            val drafts = state.drafts.toMutableMap().apply { put(state.activeProjectId, "") }
            state.copy(draft = "", drafts = drafts)
        }
        retryTurn = threadKey() to text.trim()
        retryAttachments = attachments
        // Model and skill picked for this message apply once, then the composer is back to defaults.
        val model = uiState.messageModel
        val skill = uiState.messageSkill
        if (model != null || skill != null) updateSync { it.copy(messageModel = null, messageSkill = null) }
        // Generated once per owner send and reused by any resend of it; the runtime ignores a
        // repeat of the same id in the same session, so one send can never become two turns.
        val clientMessageId = UUID.randomUUID().toString()
        val optimistic = ChatMessage(
            id = UUID.randomUUID().toString(),
            sender = Sender.USER,
            text = text.trim(),
            timestamp = nowTimestamp(),
            agent = agentId,
            blocks = AttachFormat.toBlocks(attachments),
            createdAt = System.currentTimeMillis(),
        )
        updateSync { state ->
            state.copy(messages = state.messages + listOf(optimistic), isStreaming = false, isAwaitingResponse = true, responseError = null, canRetry = false,
                stoppedSessionId = null,
                pausedTurn = null, stopRequested = false,
                lifecycle = if (state.lifecycle == "ERROR" && bridgeClient?.isConnected() == true) "ACTIVE" else state.lifecycle)
        }
        streamingMessageId = null
        chatPrefs.setLastSession(uiState.activeProjectId, sessionId, agentId)
        chatPrefs.markSent()
        onWake()
        bridgeClient?.takeIf { it.isConnected() }?.let { client ->
            if (queuedWakeNotice) {
                queuedWakeNotice = false
                updateSync { it.copy(statusSlip = "Started to answer your message", statusSlipId = System.currentTimeMillis()) }
            }
            client.send(
                "chat.send",
                withProject(JSONObject().apply {
                    put("agentId", agentId)
                    put("sessionId", sessionId)
                    put("content", text.trim())
                    put("clientMessageId", clientMessageId)
                    if (attachments.isNotEmpty()) put("attachments", AttachFormat.sendPayload(attachments))
                    putMessageOptions(this, model, skill)
                }),
            )
        } ?: run {
            pendingChatSends.add(QueuedSend(agentId, sessionId, text.trim(), uiState.activeProjectId, clientMessageId, attachments, model, skill))
            scheduleReconnect()
            if (context != null) Log.w(TAG, "chat.send queued: not connected")
        }
        return true
    }

    private fun flushQueuedMessages() {
        val client = bridgeClient?.takeIf { it.isConnected() } ?: return
        val queued = pendingChatSends.toList()
        pendingChatSends.clear()
        queued.forEach { queuedSend ->
            client.send("chat.send", JSONObject().put("agentId", queuedSend.agentId).put("sessionId", queuedSend.sessionId)
                .put("content", queuedSend.content).put("clientMessageId", queuedSend.clientMessageId)
                .apply {
                    if (queuedSend.projectId.isNotBlank()) put("projectId", queuedSend.projectId)
                    if (queuedSend.attachments.isNotEmpty()) put("attachments", AttachFormat.sendPayload(queuedSend.attachments))
                    putMessageOptions(this, queuedSend.model, queuedSend.skill)
                })
        }
        if (queuedWakeNotice && queued.isNotEmpty()) {
            queuedWakeNotice = false
            updateSync { it.copy(statusSlip = "Started to answer your message", statusSlipId = System.currentTimeMillis()) }
        }
    }

    /** Set the composer draft text, persisted per active project so switching projects
     *  restores the unsent draft for that project. */
    fun setDraft(draft: String) {
        updateSync { state ->
            val drafts = state.drafts.toMutableMap().apply { put(state.activeProjectId, draft) }
            state.copy(drafts = drafts, draft = draft)
        }
    }

    /** Switch the active project: sends `projects.switch` to the bridge and restores
     *  the unsent draft for the target project. The UI update is optimistic and is
     *  rolled back if the bridge replies with a `projects.switched` error frame. */
    fun switchProject(projectId: String) {
        val current = uiState.activeProjectId
        if (current == projectId) return
        previousActiveProjectId = current
        previousDraft = uiState.draft
        pendingSwitchProjectId = projectId
        bridgeClient?.send(
            "projects.switch",
            JSONObject().put("projectId", projectId),
        )
        // A session belongs to one project: never carry this project's thread into the next.
        sessionId = chatPrefs.getLastSession(projectId, selectedAgentId) ?: UUID.randomUUID().toString()
        streamingMessageId = null
        updateSync { state ->
            val draftForNext = state.drafts[projectId] ?: ""
            state.copy(activeProjectId = projectId, draft = draftForNext, sessionId = sessionId, messages = emptyList(),
                sessions = emptyList(), isStreaming = false, isAwaitingResponse = sessionId in awaitingSessions,
                chatStatus = null, pausedTurn = null, responseError = null, canRetry = false)
        }
    }

    /** Request creation of a new project via the `projects.create` bridge frame. */
    fun createProject(name: String, type: String) {
        bridgeClient?.sendProjectCreate(name, type)
    }

    /** Re-read the project catalogue (after Projects adds, clones or deletes one). */
    fun refreshProjects() {
        bridgeClient?.sendProjectsList()
    }

    /** Set the authoritative selected agent id used for chat.send. */
    fun setSelectedAgent(agentId: String) {
        if (selectedAgentId == agentId && uiState.selectedAgentId == agentId) return
        pendingUsageSessionId = null
        usageSessionSelection = null
        selectedAgentId = agentId
        val projectId = uiState.activeProjectId
        chatPrefs.setLastAgent(projectId, agentId)
        val candidates = uiState.sessions.filter { it.agentId == agentId }
        val remembered = chatPrefs.getLastSession(projectId, agentId)
        sessionId = candidates.find { it.id == remembered }?.id
            ?: latestConversation(candidates)?.id ?: UUID.randomUUID().toString()
        streamingMessageId = null
        updateSync { it.copy(selectedAgentId = agentId, sessionId = sessionId, isCompacting = false,
            messages = emptyList(), isStreaming = false, isAwaitingResponse = sessionId in awaitingSessions, chatStatus = null, pausedTurn = null, stopRequested = false, responseError = null, draft = "") }
        sendResync()
    }

    fun openApprovalThread(targetSessionId: String) {
        sessionId = targetSessionId
        updateSync { it.copy(sessionId = targetSessionId, messages = emptyList(), isStreaming = false, isAwaitingResponse = targetSessionId in awaitingSessions, chatStatus = null, pausedTurn = null, stopRequested = false, responseError = null, draft = "") }
        sendResync()
    }

    fun refreshAgents() { bridgeClient?.sendAgentsList() }

    /** Drop a deleted agent locally and move the selection off it; the runtime already removed its sessions. */
    private fun handleAgentDeleted(agentId: String) {
        if (agentId.isBlank()) return
        val remaining = uiState.agents.filterNot { it.id == agentId }
        updateSync { state -> state.copy(agents = remaining, sessions = state.sessions.filterNot { it.agentId == agentId }) }
        if (selectedAgentId == agentId) remaining.firstOrNull()?.let { setSelectedAgent(it.id) }
        refreshAgents()
        bridgeClient?.sendSessionsList(uiState.activeProjectId)
    }

    fun toggleStarredAgent(agentId: String) {
        chatPrefs.toggleStarredAgent(uiState.activeProjectId, agentId)
        updateSync { it.copy(starredAgentIds = chatPrefs.getStarredAgents(it.activeProjectId)) }
    }

    /** Switch is acknowledged by the runtime before history is replaced. */
    /** Usage can reference an older or archived session outside the inbox cache.
     * The runtime validates its project/agent ownership before acknowledging.
     */
    fun openUsageSession(agentId: String, targetSessionId: String) {
        if (agentId.isBlank() || targetSessionId.isBlank()) return
        setSelectedAgent(agentId)
        pendingUsageSessionId = targetSessionId
        bridgeClient?.send("sessions.switch", JSONObject()
            .put("sessionId", targetSessionId).put("agentId", agentId))
    }

    /**
     * Open a chat from a project's Chats tab. The chat may live in a project other than the
     * active one, so this switches the project first and keeps the chosen session through
     * the switch instead of the agent's latest one.
     */
    fun openProjectSession(projectId: String, agentId: String, targetSessionId: String) {
        if (projectId.isBlank() || agentId.isBlank() || targetSessionId.isBlank()) return
        if (projectId == uiState.activeProjectId) {
            openUsageSession(agentId, targetSessionId)
            return
        }
        chatPrefs.setLastAgent(projectId, agentId)
        chatPrefs.setLastSession(projectId, targetSessionId, agentId)
        pendingUsageSessionId = null
        selectedAgentId = agentId
        switchProject(projectId)
        usageSessionSelection = Triple(projectId, agentId, targetSessionId)
        updateSync { it.copy(selectedAgentId = agentId) }
    }

    /**
     * A chat was renamed, archived or deleted (from the project screen, or by another client).
     * If the open chat is gone, move to the agent's latest remaining chat, or a new one.
     */
    private fun handleSessionsChanged(payload: JSONObject) {
        val projectId = uiState.activeProjectId
        if (projectId.isBlank() || payload.optString("projectId") != projectId) return
        val arr = payload.optJSONArray("sessionIds")
        val ids = (0 until (arr?.length() ?: 0)).mapNotNull { arr?.optString(it)?.takeIf { id -> id.isNotBlank() } }.toSet()
        val change = payload.optString("change")
        if (change == "deleted" || change == "archived") {
            ids.forEach { awaitingSessions.remove(it) }
            val remaining = uiState.sessions.filterNot { it.id in ids }
            if (sessionId in ids) {
                val next = latestConversation(remaining.filter { it.agentId == selectedAgentId })?.id ?: UUID.randomUUID().toString()
                pendingUsageSessionId = null
                usageSessionSelection = null
                sessionId = next
                chatPrefs.setLastSession(projectId, next, selectedAgentId)
                streamingMessageId = null
                updateSync { it.copy(sessions = remaining, sessionId = next, isCompacting = false, messages = emptyList(), isStreaming = false,
                    isAwaitingResponse = next in awaitingSessions, chatStatus = null, pausedTurn = null, stopRequested = false,
                    canRetry = false, responseError = null) }
                sendResync()
            } else {
                updateSync { it.copy(sessions = remaining) }
            }
        }
        bridgeClient?.sendSessionsList(projectId)
    }

    fun switchSession(sessionId: String) {
        pendingUsageSessionId = null
        usageSessionSelection = null
        val session = uiState.sessions.find { it.id == sessionId && it.agentId == selectedAgentId } ?: return
        bridgeClient?.send("sessions.switch", JSONObject()
            .put("sessionId", session.id).put("agentId", selectedAgentId))
    }

    fun consumeStatusSlip(id: Long) {
        if (uiState.statusSlipId == id) updateSync { it.copy(statusSlip = null) }
    }

    /** Stop the running turn for the current thread (design §4.3 working line). */
    fun stopTurn() {
        val client = bridgeClient?.takeIf { it.isConnected() } ?: return
        if (uiState.stopRequested) return
        client.send("chat.cancel", TurnFrames.cancelPayload(selectedAgentId, sessionId))
        updateSync { it.copy(stopRequested = true) }
    }

    /** `chat.send` route and skill for one message (runtime: `route.model_group`, `skill`). */
    private fun putMessageOptions(payload: JSONObject, model: String?, skill: String?) {
        if (model != null) payload.put("route", JSONObject().put("kind", "model_group").put("group", model))
        if (!skill.isNullOrBlank()) payload.put("skill", skill)
    }

    /** Composer + › Model. Null goes back to the agent's own model. */
    fun setMessageModel(group: String?) = updateSync { it.copy(messageModel = group?.takeIf { g -> g == "@fast" || g == "@reasoning" }) }

    /** Composer + › Use a skill. Null removes it. */
    fun setMessageSkill(name: String?) = updateSync { it.copy(messageSkill = name?.takeIf { n -> n.isNotBlank() }) }

    /** Asks for the skill list behind the + sheet's "Use a skill". */
    fun loadSkillOptions() { bridgeClient?.takeIf { it.isConnected() }?.send("skills.list", JSONObject()) }

    /** Long-press › Retry on the last answer: send the owner's last message again as a new turn. */
    /**
     * Answer the last owner message again (Retry on the last answer, or on a stopped or
     * interrupted turn). The runtime replaces the previous answer and keeps the stored message,
     * so the message is not sent a second time (`chat.send {retry:true}`).
     */
    fun retryLastMessage(): Boolean {
        if (uiState.isStreaming || sessionId in awaitingSessions || uiState.isCreatingSession) return false
        val index = uiState.messages.indexOfLast { it.sender == Sender.USER }
        if (index < 0) return false
        val last = uiState.messages[index]
        if (last.text.isBlank() && last.blocks.isEmpty()) return false
        val client = bridgeClient?.takeIf { it.isConnected() } ?: run {
            onWake()
            updateSync { it.copy(responseError = "Your agents are starting. Try again in a moment.") }
            return false
        }
        awaitingSessions[sessionId] = System.currentTimeMillis()
        markWorking(sessionId, selectedAgentId)
        retryTurn = null
        streamingMessageId = null
        updateSync { it.copy(messages = it.messages.take(index + 1), isStreaming = false, isAwaitingResponse = true,
            responseError = null, canRetry = false, pausedTurn = null, stopRequested = false, stoppedSessionId = null) }
        client.send("chat.send", withProject(JSONObject()
            .put("agentId", selectedAgentId).put("sessionId", sessionId).put("content", last.text)
            .put("clientMessageId", UUID.randomUUID().toString()).put("retry", true)))
        return true
    }

    /** First run: has this phone used a chat before (local prefs, or a stored message)? */
    fun hasChattedBefore(): Boolean = chatPrefs.hasSentOnce() || uiState.sessions.any { it.lastMessage.isNotBlank() }

    /** Status screen "Stop all": cancel every running turn this app knows of. */
    fun stopAllTurns() {
        val client = bridgeClient?.takeIf { it.isConnected() } ?: return
        workingTurns.forEach { (session, value) -> client.send("chat.cancel", TurnFrames.cancelPayload(value.first, session)) }
        if (sessionId in workingTurns) updateSync { it.copy(stopRequested = true) }
    }

    /** Continue a paused turn: `chat.send {continue:true}` with empty content. */
    fun continuePausedTurn() {
        if (uiState.pausedTurn == null || sessionId in awaitingSessions || uiState.isStreaming) return
        val client = bridgeClient?.takeIf { it.isConnected() } ?: run {
            updateSync { it.copy(responseError = "Your agents are starting. Try again in a moment.") }
            return
        }
        awaitingSessions[sessionId] = System.currentTimeMillis()
        updateSync { it.copy(pausedTurn = null, isAwaitingResponse = true, responseError = null, canRetry = false) }
        client.send("chat.send", TurnFrames.continuePayload(selectedAgentId, sessionId))
    }

    /** "Stop here": the turn stays as is; only the footer is dismissed. */
    fun dismissPausedTurn() {
        if (uiState.pausedTurn != null) updateSync { it.copy(pausedTurn = null) }
    }

    fun retryFailedTurn() {
        if (uiState.responseError == null || uiState.isAwaitingResponse || uiState.isCreatingSession) return
        val turn = retryTurn?.takeIf { it.first == threadKey() } ?: return
        // Explicit retry keeps partial output and starts another model attempt.
        onSend(turn.second, selectedAgentId, retryAttachments)
    }

    fun createSession(projectId: String? = null, agentId: String? = null) {
        if (uiState.isCreatingSession) return
        if (bridgeClient?.isConnected() != true) {
            updateSync { it.copy(canRetry = false, responseError = "Your agents are starting. Try again in a moment.") }
            return
        }
        updateSync { it.copy(isCreatingSession = true, responseError = null, canRetry = false) }
        val generation = ++sessionCreationGeneration
        reconnectScheduler.schedule({ runOnMain {
            if (generation == sessionCreationGeneration && uiState.isCreatingSession) {
                updateSync { it.copy(isCreatingSession = false, responseError = "New chat timed out. Try again.") }
            }
        } }, 15, TimeUnit.SECONDS)
        bridgeClient?.send("sessions.create", JSONObject()
            .put("projectId", projectId ?: uiState.activeProjectId.takeIf { it.isNotBlank() } ?: "standalone")
            .put("agentId", agentId ?: selectedAgentId))
    }

    /**
     * Owner chose "Compact chat": the runtime summarises the older messages once and stores the
     * summary; later turns send it instead of those messages. Every message stays in the thread.
     */
    fun compactChat() {
        if (uiState.isCompacting || uiState.isStreaming || sessionId in awaitingSessions) return
        val client = bridgeClient?.takeIf { it.isConnected() } ?: run {
            updateSync { it.copy(statusSlip = "Your agents are starting. Try again in a moment.", statusSlipId = System.currentTimeMillis()) }
            return
        }
        updateSync { it.copy(isCompacting = true) }
        client.send("chat.compact", withProject(JSONObject().put("agentId", selectedAgentId).put("sessionId", sessionId)))
    }

    private fun handleChatCompacted(payload: JSONObject) {
        if (payload.optString("sessionId") != sessionId) return
        val ok = payload.optBoolean("ok", false)
        val slip = if (ok) "Earlier messages summarized" else payload.optString("message").ifBlank { "This chat could not be compacted. Try again." }
        updateSync { it.copy(isCompacting = false, statusSlip = slip, statusSlipId = System.currentTimeMillis()) }
        if (ok) sendResync()
    }

    /** User approved an interactive card: transmit `approval.decide` with decision approve. */
    fun onApprove(approvalId: String) = decide(approvalId, "approve")

    /** User rejected an interactive card: transmit `approval.decide` with decision reject. */
    fun onReject(approvalId: String) = decide(approvalId, "reject")

    /** R6 `setup_tools`: approve only the tools the owner left ticked. */
    fun onApproveWith(approvalId: String, selection: List<String>) {
        decisionSelections[approvalId] = selection
        decide(approvalId, "approve")
    }

    /** Ticked tools per approval, sent (and resent after a reconnect) with the decision. */
    private val decisionSelections = mutableMapOf<String, List<String>>()

    private fun decide(approvalId: String, decision: String) {
        val eventId = UUID.randomUUID().toString()
        // Retain the decision until the runtime acknowledges it, so a disconnect
        // before delivery does not silently lose the user's action.
        pendingDecisions[approvalId] = Triple(approvalId, decision, eventId)
        bridgeClient?.let { client ->
            client.send(
                "approval.decide",
                JSONObject().apply {
                    put("approvalId", approvalId)
                    put("decision", decision)
                    put("eventId", eventId)
                    decisionSelections[approvalId]?.let { put("selection", org.json.JSONArray(it)) }
                },
            )
        }
        // Do NOT clear pendingApproval here; clear only on approval.decided ack.
    }

    /** Translate an inbound bridge frame into UI state. Runs on the main thread. */
    fun handleIncomingFrame(type: String, payload: JSONObject) {
        trackWorkingTurns(type, payload)
        when (type) {
            // Broadcast by the runtime to every client after a confirmed change.
            "agents.created" -> if (payload.optBoolean("ok", false)) refreshAgents()
            "agents.deleted" -> if (payload.optBoolean("ok", false)) handleAgentDeleted(payload.optString("agentId"))
            "chat.delta" -> handleChatDelta(payload)
            "chat.history" -> handleChatHistory(payload)
            "chat.compacted" -> handleChatCompacted(payload)
            "turn.finished" -> handleTurnFinished(payload)
            "chat.done" -> {
                val completedSession = payload.optString("sessionId").ifBlank { sessionId }
                followedTurnSessions.add(completedSession)
                awaitingSessions.remove(completedSession)
                bridgeClient?.sendSessionsList(uiState.activeProjectId)
                if (!isCurrentThread(payload)) return
                streamingMessageId = null
                // A turn the owner stopped is a clean finish, not a failure.
                val cancelled = TurnFrames.isCancelledDone(payload)
                if (cancelled) updateSync { it.copy(stoppedSessionId = completedSession) }
                val failed = payload.optString("status") == "failed" && !cancelled
                if (!failed) retryTurn = null
                val ownershipError = payload.optJSONObject("error")?.takeIf { failed && it.optString("code") in SESSION_OWNERSHIP_CODES }
                val paused = PausedTurn.fromDone(payload)
                    ?.let { turn -> turn.copy(messageId = turn.messageId?.let { id -> liveMessageAliases[id] ?: id }) }
                updateSync {
                    it.copy(
                        isStreaming = false, isAwaitingResponse = false,
                        chatStatus = null,
                        pausedTurn = paused,
                        stopRequested = false,
                        canRetry = failed && retryTurn?.first == threadKey(),
                        responseError = if (failed)
                            payload.optJSONObject("error")?.optString("message")?.takeIf { text -> text.isNotBlank() }
                                ?: "The response could not be completed. Check providers and retry." else null,
                        draft = if (failed && it.draft.isBlank())
                            it.messages.lastOrNull { message -> message.sender == Sender.USER }?.text.orEmpty() else it.draft,
                        lifecycle = if (failed) "ERROR" else it.lifecycle,
                    )
                }
                // Nothing was stored; the draft above keeps the text for the right chat.
                ownershipError?.let { recoverSessionOwnership(it, keepError = true) }
                // A repeat of a send the runtime already has: show the stored thread, not a second turn.
                // A send refused because the chat is still answering: the earlier turn is still
                // running, so restore its state instead of leaving the chat looking idle.
                if (payload.optString("status") == "duplicate" ||
                    payload.optJSONObject("error")?.optString("code") == "TURN_IN_PROGRESS") sendResync()
            }
            "chat.cancelled" -> {
                if (!isCurrentThread(payload)) return
                // ok=true: the abort is in flight and chat.done follows. ok=false
                // (e.g. NO_ACTIVE_TURN): nothing is running, so clear the turn UI.
                if (payload.optBoolean("ok", false)) {
                    updateSync { it.copy(stopRequested = false) }
                } else {
                    awaitingSessions.remove(sessionId)
                    streamingMessageId = null
                    updateSync { it.copy(stopRequested = false, chatStatus = null, isStreaming = false, isAwaitingResponse = false) }
                }
            }
            "chat.status" -> {
                if (!isCurrentThread(payload)) return
                val status = payload.optString("status", "")
                when {
                    status == "idle" || status == "tool_done" -> updateSync { it.copy(chatStatus = null) }
                    status == "tool_running" || status == "waiting_approval" || status == "waiting_owner" -> updateSync {
                        it.copy(chatStatus = status)
                    }
                }
            }
            "approvals.list" -> {
                val arr = payload.optJSONArray("approvals")
                val requests = (0 until (arr?.length() ?: 0)).mapNotNull { arr?.optJSONObject(it)?.let(::parseApproval) }
                val currentRequest = requests.firstOrNull { it.agentId == selectedAgentId && it.sessionId == sessionId }
                updateSync { it.copy(pendingApprovals = requests, pendingApproval = currentRequest,
                    pendingApprovalAgentId = currentRequest?.agentId, pendingApprovalSessionId = currentRequest?.sessionId) }
            }
            "approval.expired" -> {
                val id = payload.optString("approvalId")
                pendingDecisions.remove(id)
                updateSync { it.copy(pendingApprovals = it.pendingApprovals.filterNot { r -> r.approvalId == id },
                    pendingApproval = it.pendingApproval?.takeUnless { r -> r.approvalId == id }) }
            }
            "approval.decided" -> {
                val aid = payload.optString("approvalId", "")
                val status = payload.optString("status", "")
                if (aid.isNotEmpty()) {
                    // Clear the pending card only after the runtime committed the decision.
                    if (status in setOf("approved", "rejected", "expired", "edited")) {
                        pendingDecisions.remove(aid)
                        updateSync { it.copy(pendingApproval = it.pendingApproval?.takeUnless { r -> r.approvalId == aid },
                            pendingApprovals = it.pendingApprovals.filterNot { r -> r.approvalId == aid }) }
                    }
                }
            }
            "approval.request" -> handleApprovalRequest(payload)
            "projects.list" -> handleProjectsList(payload)
            "projects.created" -> handleProjectsCreated(payload)
            "projects.switched" -> handleProjectsSwitched(payload)
            "sessions.listed" -> handleSessionsListed(payload)
            "sessions.changed" -> handleSessionsChanged(payload)
            "sessions.switched" -> handleSessionSwitched(payload)
            "sessions.created" -> handleSessionCreated(payload)
            "skills.list" -> {
                val arr = payload.optJSONArray("skills")
                val options = (0 until (arr?.length() ?: 0)).mapNotNull { i ->
                    arr?.optJSONObject(i)?.takeIf { it.optBoolean("enabled", false) }?.let { it.optString("name") to it.optString("description") }
                }.filter { it.first.isNotBlank() }
                updateSync { it.copy(skillOptions = options) }
            }
            "schedule.runs" -> if (payload.optString("scheduleId").let { it.isBlank() || it == "null" }) {
                val runs = com.pocketagents.ui.home.HomeInbox.parseRuns(payload.optJSONArray("runs"), scheduleTitles)
                updateSync { it.copy(recentRuns = runs) }
            }
            // A run started or ended somewhere: ask for the latest list again.
            "schedule.run" -> bridgeClient?.takeIf { it.isConnected() }?.send("schedule.runs", JSONObject().put("limit", RECENT_RUNS))
            "schedule.sync" -> {
                scheduleTitles = com.pocketagents.ui.home.HomeInbox.scheduleTitles(payload)
                if (uiState.recentRuns.isNotEmpty()) updateSync { state ->
                    state.copy(recentRuns = state.recentRuns.map { run -> run.copy(title = scheduleTitles[run.scheduleId] ?: run.title) })
                }
                val schedules = payload.optJSONArray("schedules")
                val wakes = (0 until (schedules?.length() ?: 0)).mapNotNull { index ->
                    schedules?.optJSONObject(index)?.let {
                        if (it.optBoolean("enabled", true)) it.optLong("nextRun", 0).takeIf { time -> time > 0 } else null
                    }
                }
                updateSync { it.copy(nextWakeAt = payload.optLong("nextWake", 0).takeIf { time -> time > 0 }, wakeTimes = wakes) }
            }
            "usage.summary" -> updateSync { it.copy(spendUsd = payload.optJSONObject("summary")?.optDouble("totalCostUsd")) }
            "health.status" -> updateSync { it.copy(healthSnapshot = HealthSnapshot(
                runtimeRssBytes = payload.optLong("rssBytes"), dbSizeBytes = payload.optLong("dbSizeBytes"),
                walSizeBytes = payload.optLong("walSizeBytes"), uptimeSec = payload.optDouble("uptimeSec"),
                lifecycleState = it.lifecycle)) }
            "ready" -> updateSync { it.copy(lifecycle = "ACTIVE") }
            "error" -> { /* error frames are surfaced via onError lifecycle transition */ }
        }
    }

    /**
     * Handle an inbound `chat.delta`. Looks the target message up by id independently
     * of [streamingMessageId], so interleaved streams (A, B, A) append to the existing
     * message instead of duplicating its id as a LazyColumn key.
     */
    private fun handleChatDelta(payload: JSONObject) {
        val incomingSession = payload.optString("sessionId").ifBlank { sessionId }
        if (payload.optString("delta").isNotEmpty() || payload.optBoolean("done")) awaitingSessions.remove(incomingSession)
        if (!isCurrentThread(payload)) return
        val liveMessageId = payload.optString("messageId", "")
        val delta = payload.optString("delta", "")
        val done = payload.optBoolean("done", false)
        if (liveMessageId.isEmpty()) return
        val messageId = resolveLiveMessageId(liveMessageId)

        // Browser task cards upsert by taskId into this turn's message (design §3.7).
        if (payload.optString("blockType") == "browser") {
            val card = BrowserBlockMapper.parseDelta(delta) ?: return
            updateSync { state ->
                val existingIdx = state.messages.indexOfFirst { it.id == messageId }
                if (existingIdx >= 0) {
                    val existing = state.messages[existingIdx]
                    val messages = state.messages.toMutableList()
                    messages[existingIdx] = existing.copy(blocks = BrowserBlockMapper.upsert(existing.blocks, card))
                    state.copy(messages = messages)
                } else {
                    val agentMsg = ChatMessage(
                        id = messageId,
                        sender = Sender.AGENT,
                        text = "",
                        timestamp = nowTimestamp(),
                        agent = selectedAgentId,
                        blocks = listOf(card),
                        createdAt = System.currentTimeMillis(),
                    )
                    state.copy(messages = state.messages + listOf(agentMsg), isAwaitingResponse = sessionId in awaitingSessions)
                }
            }
            return
        }

        // Tool activity arrives as a JSON payload, never as prose (§4.10). Merge
        // it into the turn's chip list by callId so running → done updates in place.
        if (payload.optString("blockType") == "tool_call") {
            val event = ToolBlockMapper.parseToolDelta(delta) ?: return
            updateSync { state ->
                val existingIdx = state.messages.indexOfFirst { it.id == messageId }
                if (existingIdx >= 0) {
                    val existing = state.messages[existingIdx]
                    val updated = existing.copy(toolCalls = ToolBlockMapper.mergeToolCall(existing.toolCalls, event))
                    val messages = state.messages.toMutableList()
                    messages[existingIdx] = updated
                    state.copy(messages = messages, isStreaming = true, isAwaitingResponse = sessionId in awaitingSessions)
                } else {
                    val agentMsg = ChatMessage(
                        id = messageId,
                        sender = Sender.AGENT,
                        text = "",
                        timestamp = nowTimestamp(),
                        agent = selectedAgentId,
                        toolCalls = listOf(event),
                        createdAt = System.currentTimeMillis(),
                    )
                    state.copy(messages = state.messages + listOf(agentMsg), isStreaming = true, isAwaitingResponse = sessionId in awaitingSessions)
                }
            }
            streamingMessageId = messageId
            return
        }

        updateSync { state ->
            val existingIdx = state.messages.indexOfFirst { it.id == messageId }
            if (existingIdx >= 0) {
                // Continuation: append to the existing message found by id.
                val updated = state.messages[existingIdx].copy(text = state.messages[existingIdx].text + delta)
                val messages = state.messages.toMutableList()
                messages[existingIdx] = updated
                state.copy(messages = messages, isStreaming = true, isAwaitingResponse = sessionId in awaitingSessions)
            } else {
                // First delta for this assistant message: append a new AGENT message.
                val agentMsg = ChatMessage(
                    id = messageId,
                    sender = Sender.AGENT,
                    text = delta,
                    timestamp = nowTimestamp(),
                    agent = selectedAgentId,
                    createdAt = System.currentTimeMillis(),
                )
                state.copy(messages = state.messages + listOf(agentMsg), isStreaming = true, isAwaitingResponse = sessionId in awaitingSessions)
            }
        }
        streamingMessageId = messageId

        if (done) {
            streamingMessageId = null
            updateSync { it.copy(isStreaming = false) }
        }
    }

    /** Map a live assistant id onto the rebuilt message that holds the same turn (see [resumableHistoryMessageId]). */
    private fun resolveLiveMessageId(liveId: String): String {
        liveMessageAliases[liveId]?.let { return it }
        val messages = uiState.messages
        if (messages.any { it.id == liveId }) return liveId
        val tail = messages.lastOrNull()
        val resumable = resumableHistoryMessageId
        if (resumable != null && tail != null && tail.id == resumable && tail.sender == Sender.AGENT && tail.toolCalls.isNotEmpty()) {
            liveMessageAliases[liveId] = resumable
            resumableHistoryMessageId = null
            return resumable
        }
        return liveId
    }

    private fun handleChatHistory(payload: JSONObject) {
        if (!isCurrentThread(payload)) return
        if (!payload.optBoolean("ok", true)) {
            recoverSessionOwnership(payload.optJSONObject("error") ?: JSONObject().put("code", payload.optString("reason")))
            return
        }
        val firstKept = payload.optJSONObject("compaction")?.optString("firstKeptMessageId").orEmpty()
        val messages = buildHistoryMessages(payload.optJSONArray("messages"))
            .map { if (firstKept.isNotEmpty() && it.id == firstKept) it.copy(summarizedBefore = true) else it }
        liveMessageAliases.clear()
        resumableHistoryMessageId = messages.lastOrNull()?.takeIf { it.sender == Sender.AGENT }?.id
        streamingMessageId = null
        // R2: the runtime is still working on this chat (the turn outlived a dropped connection
        // or was resumed after a restart). Its frames follow on this connection; nothing to retry.
        val active = payload.optBoolean("active", false)
        val waitingSince = awaitingSessions[sessionId]
        if (active) {
            if (waitingSince == null) awaitingSessions[sessionId] = System.currentTimeMillis()
        } else if (waitingSince != null && messages.any { it.sender == Sender.AGENT && it.createdAt >= waitingSince }) awaitingSessions.remove(sessionId)
        updateSync { state -> state.copy(messages = messages, isStreaming = false, isAwaitingResponse = sessionId in awaitingSessions, chatStatus = null,
            canRetry = if (active) false else state.canRetry,
            responseError = if (active) null else state.responseError) }
    }

    /**
     * Rebuild the thread from persisted rows. Tool rows become activity rows on
     * their assistant turn (with the call's arguments, so sentences match the
     * live view); browser blocks restore the task card; the rounds of one tool
     * loop fold into a single agent message like the live stream.
     */
    private fun buildHistoryMessages(arr: org.json.JSONArray?): List<ChatMessage> {
        val messages = mutableListOf<ChatMessage>()
        val callArguments = mutableMapOf<String, String>()
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val m = arr.optJSONObject(i) ?: continue
                val role = m.optString("role", "")
                val blocksJson = m.optString("blocksJson", "")
                val browserCards = BrowserBlockMapper.fromBlocksJson(blocksJson)
                if (role == "tool") {
                    // Tool rows exist once for transcript anatomy. They become a
                    // chip on the assistant turn they belong to, never a message.
                    val chip = ToolBlockMapper.chipFromToolRow(blocksJson, m.optString("content", ""))
                        ?.let { c -> c.copy(argumentsText = c.argumentsText ?: c.callId?.let { callArguments[it] }) }
                    val agentIdx = messages.indexOfLast { it.sender == Sender.AGENT }
                    if (agentIdx >= 0) {
                        var target = messages[agentIdx]
                        if (chip != null) target = target.copy(toolCalls = ToolBlockMapper.mergeToolCall(target.toolCalls, chip))
                        browserCards.forEach { card -> target = target.copy(blocks = BrowserBlockMapper.upsert(target.blocks, card)) }
                        messages[agentIdx] = target
                    }
                    continue
                }
                if (role == "assistant") callArguments.putAll(ToolBlockMapper.toolCallArguments(blocksJson))
                // Only real conversation roles are messages; unknown roles must
                // not silently become user turns.
                val sender = when (role) {
                    "user" -> Sender.USER
                    "assistant" -> Sender.AGENT
                    else -> continue
                }
                val text = m.optString("content", "")
                // A round that only requested tools may hold no prose; keep it
                // so its tool chips stay under the right turn.
                if (sender == Sender.AGENT && text.isBlank() && !ToolBlockMapper.hasToolCallBlocks(blocksJson) && browserCards.isEmpty()) continue
                val previous = messages.lastOrNull()
                if (sender == Sender.AGENT && previous?.sender == Sender.AGENT && previous.toolCalls.isNotEmpty()) {
                    // Next round of the same tool loop: one message per turn, as live.
                    var merged = previous.copy(text = listOf(previous.text, text).filter { it.isNotBlank() }.joinToString("\n\n"))
                    browserCards.forEach { card -> merged = merged.copy(blocks = BrowserBlockMapper.upsert(merged.blocks, card)) }
                    messages[messages.lastIndex] = merged
                    continue
                }
                var blocks: List<com.pocketagents.ui.blocks.Block> = if (sender == Sender.USER) AttachFormat.fileBlocks(blocksJson) else emptyList()
                browserCards.forEach { card -> blocks = BrowserBlockMapper.upsert(blocks, card) }
                messages.add(
                    ChatMessage(
                        id = m.optString("id", UUID.randomUUID().toString()),
                        sender = sender,
                        text = text,
                        timestamp = formatTs(m.optLong("ts", 0)),
                        agent = selectedAgentId,
                        blocks = blocks,
                        createdAt = m.optLong("ts", 0),
                    ),
                )
            }
        }
        return messages.map(::linkBrowserSteps)
    }

    /**
     * Live browser deltas carry the task's site; persisted tool rows do not. Link each
     * browser step to its turn's card by taskId so history reads (and groups) the same
     * as live. Title/url stay per step: each step's own recorded page wins.
     */
    private fun linkBrowserSteps(message: ChatMessage): ChatMessage {
        if (message.sender != Sender.AGENT) return message
        val cards = message.blocks.filterIsInstance<com.pocketagents.ui.blocks.Block.Browser>()
        if (cards.isEmpty() || message.toolCalls.none { it.browser == null && ActivitySentences.isBrowserTool(it.name) }) return message
        val byTask = cards.associateBy { it.taskId }
        return message.copy(toolCalls = message.toolCalls.map { call ->
            if (call.browser != null || !ActivitySentences.isBrowserTool(call.name)) return@map call
            val card = ActivitySentences.taskIdOf(call)?.let(byTask::get) ?: cards.singleOrNull() ?: return@map call
            if (card.domain.isBlank()) call else call.copy(browser = BrowserRef(taskId = card.taskId, domain = card.domain))
        })
    }

    private fun parseApproval(payload: JSONObject): ApprovalRequest = ApprovalRequest(
            approvalId = payload.optString("approvalId", UUID.randomUUID().toString()),
            taskId = payload.optString("taskId", ""),
            runId = payload.optString("runId", ""),
            kind = payload.optString("kind", "tool_call"),
            toolName = payload.optString("toolName", "").takeIf { it.isNotEmpty() },
            summary = payload.optString("summary", ""),
            payload = payload.optJSONObject("payload") ?: JSONObject(),
            expiresAt = payload.optLong("expiresAt", 0),
            policy = payload.optString("policy", "wake_and_ask"),
            notify = payload.optBoolean("notify", false),
            agentId = payload.optString("agentId").takeIf { it.isNotBlank() },
            sessionId = payload.optString("sessionId").takeIf { it.isNotBlank() },
            agentName = payload.optString("agentName").takeIf { it.isNotBlank() }
                ?: payload.optJSONObject("payload")?.optString("agentName")?.takeIf { it.isNotBlank() },
            prompt = payload.optString("prompt").takeIf { it.isNotBlank() },
        )

    private fun handleApprovalRequest(payload: JSONObject) {
        val request = parseApproval(payload)
        val approvalSession = payload.optString("sessionId")
        if (approvalSession.isNotBlank()) awaitingSessions.remove(approvalSession)
        updateSync { state -> state.copy(pendingApproval = request, pendingApprovals = state.pendingApprovals.filterNot { it.approvalId == request.approvalId } + request,
            isStreaming = if (approvalSession.isBlank() || approvalSession == sessionId) false else state.isStreaming,
            isAwaitingResponse = sessionId in awaitingSessions,
            pendingApprovalAgentId = payload.optString("agentId").takeIf { it.isNotBlank() },
            pendingApprovalSessionId = payload.optString("sessionId").takeIf { it.isNotBlank() }) }
    }

    private fun handleProjectsList(payload: JSONObject) {
        val items = mutableListOf<ProjectItem>()
        val arr = payload.optJSONArray("projects")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                items.add(
                    ProjectItem(
                        id = o.optString("id", ""),
                        name = o.optString("name", ""),
                        type = o.optString("type", "git_repo"),
                        workspaceDir = o.optString("workspaceDir", ""),
                        createdAt = o.optLong("createdAt", 0),
                    ),
                )
            }
        }
        val adopted = uiState.activeProjectId.isBlank() && items.isNotEmpty()
        updateSync { state ->
            var nextActive = state.activeProjectId
            if (nextActive.isBlank() && items.isNotEmpty()) nextActive = items[0].id
            val draftForNext = state.drafts[nextActive] ?: ""
            chatPrefs.initializeStarredAgents(nextActive, state.agents.map { it.id })
            val restoredAgent = chatPrefs.getLastAgent(nextActive) ?: selectedAgentId
            selectedAgentId = restoredAgent
            state.copy(projects = items, activeProjectId = nextActive, draft = draftForNext,
                selectedAgentId = restoredAgent, starredAgentIds = chatPrefs.getStarredAgents(nextActive))
        }
        if (adopted) {
            // The runtime may have a different project open (it boots into its default).
            // Open the one the app shows so chat history and sends use its database.
            bridgeClient?.send("projects.switch", JSONObject().put("projectId", uiState.activeProjectId))
            return
        }
        bridgeClient?.sendSessionsList(uiState.activeProjectId)
    }

    private fun handleProjectsCreated(payload: JSONObject) {
        if (!payload.optBoolean("ok", false)) return
        val proj = payload.optJSONObject("project") ?: return
        val item = ProjectItem(
            id = proj.optString("id", ""),
            name = proj.optString("name", ""),
            type = proj.optString("type", "git_repo"),
            workspaceDir = proj.optString("workspaceDir", ""),
            createdAt = proj.optLong("createdAt", 0),
        )
        updateSync { state ->
            val projects = if (state.projects.any { it.id == item.id }) {
                state.projects.map { if (it.id == item.id) item else it }
            } else {
                state.projects + item
            }
            var nextActive = state.activeProjectId
            if (nextActive.isBlank()) nextActive = item.id
            val draftForNext = state.drafts[nextActive] ?: ""
            state.copy(projects = projects, activeProjectId = nextActive, draft = draftForNext)
        }
    }

    /** Confirm or roll back an optimistic project switch based on the bridge reply. */
    private fun handleProjectsSwitched(payload: JSONObject) {
        if (!payload.optBoolean("ok", false)) {
            pendingSwitchProjectId = null
            updateSync { it.copy(activeProjectId = previousActiveProjectId, draft = previousDraft) }
            return
        }
        pendingSwitchProjectId = null
        val projectId = payload.optString("projectId").ifBlank { uiState.activeProjectId }
        selectedAgentId = chatPrefs.getLastAgent(projectId) ?: selectedAgentId
        sessionId = chatPrefs.getLastSession(projectId, selectedAgentId) ?: UUID.randomUUID().toString()
        updateSync { it.copy(activeProjectId = projectId, selectedAgentId = selectedAgentId,
            sessionId = sessionId, messages = emptyList(), sessions = emptyList(), isStreaming = false, isAwaitingResponse = sessionId in awaitingSessions, responseError = null) }
        bridgeClient?.sendSessionsList(projectId)
    }

    private fun handleSessionsListed(payload: JSONObject) {
        if (!payload.optBoolean("ok", false)) return
        if (payload.optString("projectId").let { it.isNotBlank() && it != uiState.activeProjectId }) return
        // The archived list belongs to the project screen; the chat keeps live chats only.
        if (payload.optBoolean("archived", false)) return
        val arr = payload.optJSONArray("sessions")
        val sessions = (0 until (arr?.length() ?: 0)).mapNotNull { index ->
            arr?.optJSONObject(index)?.let { item -> SessionItem(
                id = item.optString("id"), agentId = item.optString("agentId", item.optString("agent_id")),
                title = item.optString("title"), startedAt = item.optLong("startedAt", item.optLong("started_at")),
                lastMessageAt = item.optLong("lastMessageAt", item.optLong("last_message_at")),
                lastMessage = com.pocketagents.ui.home.HomePresentation.conversationPreview(item.optString("lastMessage"))) }
        }
        val remembered = chatPrefs.getLastSession(uiState.activeProjectId, selectedAgentId)
        val candidates = sessions.filter { it.agentId == selectedAgentId }
        val queuedForCurrent = pendingChatSends.any { it.agentId == selectedAgentId && it.sessionId == sessionId }
        val explicitUsageSession = usageSessionSelection == Triple(uiState.activeProjectId, selectedAgentId, sessionId)
        val target = if (queuedForCurrent || pendingUsageSessionId != null || explicitUsageSession) null else candidates.find { it.id == sessionId } ?: candidates.find { it.id == remembered }
            ?: latestConversation(candidates)
        val changed = target != null && target.id != sessionId
        if (target != null) sessionId = target.id
        updateSync { it.copy(sessions = sessions, sessionId = sessionId, sessionsLoaded = true,
            messages = if (changed) emptyList() else it.messages, isStreaming = if (changed) false else it.isStreaming, isAwaitingResponse = sessionId in awaitingSessions) }
        chatPrefs.setLastSession(uiState.activeProjectId, sessionId, selectedAgentId)
        if (pendingUsageSessionId == null && (changed || uiState.messages.isEmpty())) sendResync()
        flushQueuedMessages()
    }

    private fun handleSessionSwitched(payload: JSONObject) {
        if (!payload.optBoolean("ok", false)) {
            if (pendingUsageSessionId != null) {
                pendingUsageSessionId = null
                updateSync { it.copy(responseError = "This run's conversation could not be opened. It may have been deleted.") }
            }
            return
        }
        if (!matchesSelection(payload)) return
        val target = payload.optString("sessionId")
        if (target == pendingUsageSessionId) {
            usageSessionSelection = Triple(uiState.activeProjectId, selectedAgentId, target)
            pendingUsageSessionId = null
        }
        if (target.isBlank()) return
        sessionId = target
        chatPrefs.setLastSession(uiState.activeProjectId, target, selectedAgentId)
        updateSync { it.copy(sessionId = target, isCompacting = false, messages = emptyList(), isStreaming = false, isAwaitingResponse = target in awaitingSessions, chatStatus = null, pausedTurn = null, stopRequested = false, responseError = null) }
        sendResync()
    }

    private fun handleSessionCreated(payload: JSONObject) {
        if (!matchesSelection(payload)) return
        updateSync { it.copy(isCreatingSession = false) }
        if (!payload.optBoolean("ok", false)) {
            updateSync { it.copy(responseError = "New chat could not be created. Try again.") }
            return
        }
        handleSessionSwitched(payload)
        val drafts = uiState.drafts.toMutableMap().apply { put(uiState.activeProjectId, "") }
        updateSync { it.copy(draft = "", drafts = drafts, createdSessionVersion = it.createdSessionVersion + 1, canRetry = false) }
        bridgeClient?.sendSessionsList(uiState.activeProjectId)
    }

    private fun matchesSelection(payload: JSONObject): Boolean =
        payload.optString("agentId").let { it.isBlank() || it == selectedAgentId } &&
        payload.optString("projectId").let { it.isBlank() || it == uiState.activeProjectId }

    private fun isCurrentThread(payload: JSONObject): Boolean = matchesSelection(payload) &&
        payload.optString("sessionId").let { it.isBlank() || it == sessionId }

    private fun sendResync() {
        bridgeClient?.let { client ->
            client.send(
                "chat.resync",
                withProject(JSONObject().put("sessionId", sessionId).put("agentId", selectedAgentId)),
            )
        }
    }

    /** Address chat frames to the project the app shows; the runtime refuses another one. */
    private fun withProject(payload: JSONObject): JSONObject = payload.apply {
        uiState.activeProjectId.takeIf { it.isNotBlank() }?.let { put("projectId", it) }
    }

    /**
     * The runtime refused a resync/send because the session lives in another project, or it has
     * another project open. A session belongs to exactly one project, so either reopen the
     * app's project on the runtime, or drop the remembered session for this project and use the
     * agent's own conversation here (a new one if it has none).
     */
    private fun recoverSessionOwnership(error: JSONObject, keepError: Boolean = false) {
        val code = error.optString("code")
        val owner = error.optString("projectId")
        val projectId = uiState.activeProjectId
        if (projectId.isBlank()) return
        if (code == "PROJECT_NOT_ACTIVE" || (code == "SESSION_IN_OTHER_PROJECT" && owner == projectId)) {
            bridgeClient?.send("projects.switch", JSONObject().put("projectId", projectId))
            return
        }
        if (code != "SESSION_IN_OTHER_PROJECT") return
        val stale = sessionId
        val next = latestConversation(uiState.sessions.filter { it.agentId == selectedAgentId && it.id != stale })?.id
            ?: UUID.randomUUID().toString()
        awaitingSessions.remove(stale)
        sessionId = next
        chatPrefs.setLastSession(projectId, next, selectedAgentId)
        streamingMessageId = null
        updateSync { it.copy(sessionId = next, messages = emptyList(), isStreaming = false, isAwaitingResponse = next in awaitingSessions,
            chatStatus = null, pausedTurn = null, canRetry = false, responseError = if (keepError) it.responseError else null) }
        sendResync()
    }

    private fun formatTs(ms: Long): String = timestampFormat.format(Date(ms))

    /**
     * Build a ChatViewModel configured from the persisted runtime config written by
     * [com.pocketagents.agent.AgentService] into `filesDir/bridge_auth.json` (port +
     * per-launch token), falling back to a default dev token when absent.
     *
     * Config is read off the main thread so composition is never blocked; the client is
     * rebuilt with the real token inside [connect].
     */
    companion object {
        /**
         * Newest session that holds a message, else the newest at all. An empty session
         * (created by a resync for a fresh id) is newer than the real conversation and
         * must not hide it when nothing is remembered (e.g. after a reinstall).
         */
        fun latestConversation(sessions: List<SessionItem>): SessionItem? =
            sessions.filter { it.lastMessage.isNotBlank() }.maxByOrNull { it.lastMessageAt }
                ?: sessions.maxByOrNull { it.lastMessageAt }

        private const val WORKING_STALE_MS = 10 * 60_000L
        private const val RECENT_RUNS = 6
        private const val CONNECTION_FAILED = "Lost the connection to your agents. Retry when they are back."
        private val SESSION_OWNERSHIP_CODES = setOf("SESSION_IN_OTHER_PROJECT", "PROJECT_NOT_ACTIVE")
        @JvmStatic
        fun create(context: Context, onWake: () -> Unit = {}): ChatViewModel {
            val chatPrefs = ChatPrefs.create(context)
            return ChatViewModel(
                null,
                UUID.randomUUID().toString(),
                "ws://$BRIDGE_HOST:$DEFAULT_BRIDGE_PORT",
                onWake,
                context,
                chatPrefs,
            )
        }

        /** Test-only constructor accepting a pre-built client. */
        @JvmStatic
        fun createForTest(bridgeClient: BridgeClient, sessionId: String = "sess-1"): ChatViewModel {
            val chatPrefs = ChatPrefs.createForTest(null)
            return ChatViewModel(bridgeClient, sessionId, "ws://127.0.0.1:1", {}, null, chatPrefs)
        }
    }
}
