package com.pocketagents.bridge

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONArray
import org.json.JSONObject

typealias ReadyCallback = (serverSeq: Int) -> Unit
typealias ErrorCallback = (code: Int, message: String, retryable: Boolean) -> Unit
typealias MessageCallback = (type: String, payload: JSONObject, seq: Int) -> Unit

class BridgeClient(
    private val url: String,
    initialToken: String,
    /** False for the supervisor, which owns the token and hands it to the runtime. */
    private val followPublishedToken: Boolean = true,
) : BridgeTransport {
    /**
     * The runtime's token changes every launch. A client created while `bridge_auth.json` still
     * held the previous launch's token (the app starts before the new runtime) kept retrying
     * with it and was rejected (`bridge.connection.auth.rejected`) once the runtime listened.
     * Reconnects re-read the token the `:agent` process published for this port.
     */
    @Volatile private var token: String = initialToken
    private val client = OkHttpClient.Builder()
        .pingInterval(15, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build()

    private val reconnectLock = Any()
    private var webSocket: WebSocket? = null
    private var reconnectThread: Thread? = null
    private val reconnectAttempts = AtomicInteger(0)

    private val lastAckedSeq = AtomicInteger(0)
    private val serverSeq = AtomicInteger(0)
    private val connected = AtomicBoolean(false)
    private val intentionalDisconnect = AtomicBoolean(false)

    private val capabilities = listOf("chat", "approvals")

    override var onReady: ReadyCallback? = null
    override var onError: ErrorCallback? = null
    override var onMessage: MessageCallback? = null
    override var onDisconnected: (() -> Unit)? = null

    /** Agent catalogue responses. */
    var onAgentsList: ((payload: JSONObject) -> Unit)? = null
    var onAgentDetail: ((payload: JSONObject) -> Unit)? = null
    var onAgentUpdated: ((payload: JSONObject) -> Unit)? = null

    /** Skills attached to a specific agent. */
    var onSkillsListForAgent: ((payload: JSONObject) -> Unit)? = null
    /** Installed skill catalogue (`skills.list`): id, name, description, enabled. */
    var onSkillsList: ((payload: JSONObject) -> Unit)? = null

    /** Skill attach/detach acknowledgments from the runtime. */
    var onSkillsAttached: ((payload: JSONObject) -> Unit)? = null
    var onSkillsDetached: ((payload: JSONObject) -> Unit)? = null

    /** MCP servers attached to a specific agent, with per-server tool subsets. */
    var onMcpListForAgent: ((payload: JSONObject) -> Unit)? = null
    var onMcpAttached: ((payload: JSONObject) -> Unit)? = null
    var onMcpDetached: ((payload: JSONObject) -> Unit)? = null

    /** Session management callbacks. */
    var onSessionsList: ((payload: JSONObject) -> Unit)? = null
    var onSessionSwitched: ((payload: JSONObject) -> Unit)? = null
    var onSessionCreated: ((payload: JSONObject) -> Unit)? = null

    override fun isConnected(): Boolean = connected.get()

    fun getServerSeq(): Int = serverSeq.get()

    fun getLastAckedSeq(): Int = lastAckedSeq.get()

    override fun connect(resumeFromSeq: Int) {
        if (connected.get()) return
        synchronized(reconnectLock) {
            cancelReconnectLocked()
        }
        intentionalDisconnect.set(false)
        val request = Request.Builder()
            .url(url)
            .header("x-token", token)
            .build()
        client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (intentionalDisconnect.get()) {
                    webSocket.close(1000, "stale")
                    return@onOpen
                }
                this@BridgeClient.webSocket = webSocket
                synchronized(reconnectLock) {
                    reconnectAttempts.set(0)
                    reconnectThread = null
                }
                sendHello(resumeFromSeq)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleFrame(text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                connected.set(false)
                onDisconnected?.invoke()
                scheduleReconnect()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                connected.set(false)
                onDisconnected?.invoke()
                if (!intentionalDisconnect.get()) {
                    scheduleReconnect()
                }
            }
        })
    }

    override fun send(type: String, payload: JSONObject, id: String?) {
        webSocket?.send(makeFrame(type, payload, id).toString())
    }

    fun send(type: String, payload: JSONObject) {
        send(type, payload, null)
    }

    /** Send a `schedule.update` frame to create/update/pause/resume a schedule on the runtime. */
    fun sendScheduleUpdate(
        id: String,
        projectId: String,
        agentId: String,
        cronExpr: String?,
        runAt: Long?,
        nextRun: Long?,
        enabled: Boolean,
        wakePolicy: String,
        preauthJson: String?,
    ) {
        val payload = JSONObject()
        val schedule = JSONObject().apply {
            put("id", id)
            put("projectId", projectId)
            put("agentId", agentId)
            put("cronExpr", cronExpr)
            put("runAt", runAt)
            put("nextRun", nextRun)
            put("enabled", enabled)
            put("wakePolicy", wakePolicy)
            put("preauthJson", preauthJson)
        }
        payload.put("schedule", schedule)
        send("schedule.update", payload, null)
    }

    /** Request the full agent catalogue (id, name, instructions, config_json, approval_mode, enabled). */
    fun sendAgentsList() {
        send("agents.list", JSONObject())
    }

    /** Request a single agent's detail by id. */
    fun sendAgentGet(agentId: String) {
        send("agents.get", JSONObject().put("agentId", agentId))
    }

    /** Update an agent's mutable fields (name, instructions, config_json, approval_mode, enabled). */
    fun sendAgentUpdate(
        agentId: String,
        name: String? = null,
        instructions: String? = null,
        configJson: String? = null,
        approvalMode: String? = null,
        enabled: Boolean? = null,
        description: String? = null,
    ) {
        val payload = JSONObject().put("agentId", agentId)
        name?.let { payload.put("name", it) }
        description?.let { payload.put("description", it) }
        instructions?.let { payload.put("instructions", it) }
        configJson?.let { payload.put("configJson", it) }
        approvalMode?.let { payload.put("approvalMode", it) }
        enabled?.let { payload.put("enabled", it) }
        send("agents.update", payload)
    }

    /**
     * Create an agent (`agents.create`). Returns the request envelope id, which the
     * runtime echoes as `requestId` in the broadcast `agents.created` frame.
     */
    fun sendAgentCreate(payload: JSONObject): String {
        val id = java.util.UUID.randomUUID().toString()
        send("agents.create", payload, id)
        return id
    }

    /** Delete an agent and its conversations (`agents.delete`). Returns the request id. */
    fun sendAgentDelete(agentId: String): String {
        val id = java.util.UUID.randomUUID().toString()
        send("agents.delete", JSONObject().put("agentId", agentId), id)
        return id
    }

    /** List every installed skill. */
    fun sendSkillsList() {
        send("skills.list", JSONObject())
    }

    /** List skills attached to a given agent. */
    fun sendSkillsListForAgent(agentId: String) {
        send("skills.listForAgent", JSONObject().put("agentId", agentId))
    }

    /** Attach a skill to an agent. */
    fun sendSkillsAttach(agentId: String, skillId: String) {
        send("skills.attach", JSONObject().put("agentId", agentId).put("skillId", skillId))
    }

    /** Detach a skill from an agent. */
    fun sendSkillsDetach(agentId: String, skillId: String) {
        send("skills.detach", JSONObject().put("agentId", agentId).put("skillId", skillId))
    }

    /** List MCP servers attached to a given agent. */
    fun sendMcpListForAgent(agentId: String) {
        send("mcp.listForAgent", JSONObject().put("agentId", agentId))
    }

    /** Attach an MCP server to an agent, granting a subset of tools. */
    fun sendMcpAttach(agentId: String, serverId: String, toolIds: List<String>) {
        send("mcp.attach", JSONObject().apply {
            put("agentId", agentId)
            put("serverId", serverId)
            // The runtime reads `tools`; `toolIds` is kept for older builds.
            put("tools", JSONArray(toolIds))
            put("toolIds", JSONArray(toolIds))
        })
    }

    /** Request the live provider model catalogue (`models.list`, design §3.8). */
    fun sendModelsList(provider: String? = null) {
        send("models.list", JSONObject().apply { provider?.let { put("provider", it) } })
    }

    /** Detach an MCP server from an agent. */
    fun sendMcpDetach(agentId: String, serverId: String) {
        send("mcp.detach", JSONObject().apply {
            put("agentId", agentId)
            put("serverId", serverId)
        })
    }

    /** Request the full project catalogue (id, name, type, workspace_dir, created_at). */
    fun sendProjectsList() {
        send("projects.list", JSONObject())
    }

    /** Request the list of sessions for a project (optionally filtered by agent). */
    fun sendSessionsList(projectId: String, agentId: String? = null) {
        val payload = JSONObject().apply {
            put("projectId", projectId)
            agentId?.let { put("agentId", it) }
        }
        send("sessions.list", payload)
    }

    /** Switch to a specific session. */
    fun sendSessionSwitch(sessionId: String) {
        send("sessions.switch", JSONObject().put("sessionId", sessionId))
    }

    /** Create a new session (optionally attached to a project). */
    fun sendSessionCreate(projectId: String, agentId: String? = null) {
        val payload = JSONObject().apply {
            put("projectId", projectId)
            agentId?.let { put("agentId", it) }
        }
        send("sessions.create", payload)
    }

    /** Create a new project (name, type, optional workspace_dir / context_path). */
    fun sendProjectCreate(
        name: String,
        type: String,
        workspaceDir: String? = null,
        contextPath: String? = null,
    ) {
        val payload = JSONObject().apply {
            put("name", name)
            put("type", type)
            workspaceDir?.let { put("workspaceDir", it) }
            contextPath?.let { put("contextPath", it) }
        }
        send("projects.create", payload)
    }

    override fun disconnect() {
        intentionalDisconnect.set(true)
        synchronized(reconnectLock) {
            cancelReconnectLocked()
        }
        webSocket?.close(1000, "client disconnect")
        webSocket = null
        connected.set(false)
    }

    private fun sendHello(resumeFromSeq: Int) {
        val payload = JSONObject()
        payload.put("capabilities", JSONArray(capabilities))
        payload.put("token", token)
        if (resumeFromSeq > 0) {
            payload.put("resumeFromSeq", resumeFromSeq)
        }
        send("hello", payload, null)
    }

    private fun handleFrame(text: String) {
        try {
            val msg = JSONObject(text)
            val seq = msg.optInt("seq", 0)
            if (seq > 0) lastAckedSeq.set(seq)
            when (val type = msg.optString("type")) {
                "ready" -> {
                    val payload = msg.optJSONObject("payload") ?: JSONObject()
                    serverSeq.set(payload.optInt("serverSeq", 0))
                    connected.set(true)
                    onReady?.invoke(serverSeq.get())
                }
                "error" -> {
                    val payload = msg.optJSONObject("payload") ?: JSONObject()
                    val code = payload.optInt("code", 0)
                    val message = payload.optString("message", "")
                    val retryable = payload.optBoolean("retryable", false)
                    onError?.invoke(code, message, retryable)
                    if (!retryable) disconnect()
                }
                "ping" -> {
                    val payload = msg.optJSONObject("payload") ?: JSONObject()
                    send("pong", payload, null)
                }
                else -> {
                    val payload = msg.optJSONObject("payload") ?: JSONObject()
                    when (type) {
                        "agents.list" -> onAgentsList?.invoke(payload)
                        "agents.detail" -> onAgentDetail?.invoke(payload)
                        "agents.updated" -> onAgentUpdated?.invoke(payload)
                        "skills.listForAgent" -> onSkillsListForAgent?.invoke(payload)
                        "skills.list" -> onSkillsList?.invoke(payload)
                        "skills.attached" -> onSkillsAttached?.invoke(payload)
                        "skills.detached" -> onSkillsDetached?.invoke(payload)
                        "mcp.listForAgent", "mcp.listForAgent_result" -> onMcpListForAgent?.invoke(payload)
                        "mcp.attached" -> onMcpAttached?.invoke(payload)
                        "mcp.detached" -> onMcpDetached?.invoke(payload)
                        else -> onMessage?.invoke(type, payload, seq)
                    }
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun makeFrame(type: String, payload: JSONObject, id: String? = null): JSONObject {
        return JSONObject().apply {
            put("v", 1)
            put("id", id ?: java.util.UUID.randomUUID().toString())
            put("type", type)
            put("ts", System.currentTimeMillis())
            put("payload", payload)
        }
    }

    private fun scheduleReconnect() {
        synchronized(reconnectLock) {
            if (intentionalDisconnect.get()) return
            cancelReconnectLocked()
            val attempt = reconnectAttempts.incrementAndGet()
            val shift = (attempt - 1).coerceIn(0, 30)
            val delayMs = (1000L * (1L shl shift)).coerceAtMost(30_000L)
            reconnectThread = Thread({
                try {
                    Thread.sleep(delayMs)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
                if (!intentionalDisconnect.get()) {
                    refreshToken()
                    connect(lastAckedSeq.get())
                }
            }, "bridge-reconnect")
            reconnectThread?.start()
        }
    }

    /** Runs on the reconnect thread: the published token for this client's port, if it changed. */
    private fun refreshToken() {
        if (followPublishedToken) publishedToken(authFile, url)?.let { token = it }
    }

    companion object {
        /** `filesDir/bridge_auth.json`, set by each process that talks to the runtime. */
        @Volatile var authFile: java.io.File? = null

        /** The token in [file] when it was published for [url]'s port; null otherwise. */
        internal fun publishedToken(file: java.io.File?, url: String): String? = try {
            val json = JSONObject((file ?: return null).readText())
            val port = json.optInt("port", -1)
            json.optString("token").takeIf { it.isNotBlank() && url.endsWith(":$port") }
        } catch (_: Exception) {
            null
        }
    }

    private fun cancelReconnectLocked() {
        reconnectThread?.interrupt()
        reconnectThread = null
    }
}
