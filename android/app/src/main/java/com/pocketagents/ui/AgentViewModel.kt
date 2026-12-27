package com.pocketagents.ui

import android.content.Context
import com.pocketagents.bridge.BridgeClient
import org.json.JSONObject
import android.util.Log
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

private const val TAG = "AgentViewModel"

data class AgentItem(
    val id: String,
    val name: String,
    val description: String,
    val instructions: String,
    val configJson: String,
    val approvalMode: String,
    val enabled: Boolean,
)

/** One installed skill, for the per-agent skill picker. */
data class AgentSkillOption(val id: String, val name: String, val description: String, val enabled: Boolean)

data class AgentUiState(
    val agents: List<AgentItem> = emptyList(),
    val selectedAgentId: String = "agent-lead-gen",
    val attachedSkillIds: Set<String> = emptySet(),
    /** Every installed skill (`skills.list`), so the editor shows names and can attach any of them. */
    val skillCatalog: List<AgentSkillOption> = emptyList(),
    /** Global MCP catalogue (`mcp.list`), used to find bundled built-in servers. */
    val mcpServers: List<McpServerInfo> = emptyList(),
    /** Servers attached to the selected agent (`mcp.listForAgent`). */
    val attachedMcpServerIds: Set<String> = emptySet(),
    val modelProviders: List<ProviderModels> = emptyList(),
    val modelsLoading: Boolean = false,
    val modelsError: String? = null,
    val isLoading: Boolean = false,
    val error: String? = null,
    /** Bumped when this screen's save is confirmed by the runtime (drives the "Saved" notice). */
    val saveConfirmed: Long = 0,
    /** Why this screen's last save failed, or null. */
    val saveError: String? = null,
    /** Progress of this screen's agents.create / agents.delete request. */
    val mutation: AgentMutationState = AgentMutationState(),
)

/**
 * ViewModel for the Agent configuration screen. Reads/writes agents and agent_skills
 * via the loopback bridge RPCs (agents.list / agents.get / agents.update and
 * skills.attach / skills.detach). Unit-testable on a plain JVM by injecting a fake
 * BridgeClient; blocking config IO never runs on the main thread.
 */
class AgentViewModel private constructor(
    private var bridgeClient: BridgeClient?,
    private val context: Context?,
) {
    private var _uiState = AgentUiState()
    val uiState: AgentUiState
        get() = _uiState

    private val observers = mutableListOf<(AgentUiState) -> Unit>()

    private val configIoExecutor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private var reconnecting = false

    private fun runOnMain(block: () -> Unit) {
        try {
            val mainLooper = android.os.Looper.getMainLooper()
            if (android.os.Looper.myLooper() == mainLooper) {
                block()
            } else {
                android.os.Handler(mainLooper).post(block)
            }
        } catch (_: Exception) {
            block()
        }
    }

    private fun updateSync(fn: (AgentUiState) -> AgentUiState) {
        _uiState = fn(_uiState)
        val snapshot = _uiState
        observers.forEach { it(snapshot) }
    }

    private fun updateOnMain(fn: (AgentUiState) -> AgentUiState) {
        runOnMain { updateSync(fn) }
    }

    fun observeState(listener: (AgentUiState) -> Unit) {
        runOnMain {
            observers.add(listener)
            listener(_uiState)
        }
    }

    fun connect(lifecycleOwner: androidx.lifecycle.LifecycleOwner? = null) {
        lifecycleOwner?.lifecycle?.addObserver(object : androidx.lifecycle.DefaultLifecycleObserver {
            override fun onDestroy(owner: androidx.lifecycle.LifecycleOwner) {
                disconnect()
            }
        })
        if (bridgeClient != null) {
            runOnMain {
                wireBridgeClient(bridgeClient!!)
                bridgeClient!!.connect()
            }
            return
        }
        configIoExecutor.execute {
            val (port, token) = readConfig()
            runOnMain {
                bridgeClient = BridgeClient("ws://127.0.0.1:$port", token)
                wireBridgeClient(bridgeClient!!)
                bridgeClient!!.connect()
            }
        }
    }

    private fun wireBridgeClient(client: BridgeClient) {
        client.onReady = {
            fetchAgents()
            client.send("mcp.list", JSONObject())
            client.sendSkillsList()
        }
        client.onSkillsList = { payload ->
            runOnMain {
                val arr = payload.optJSONArray("skills")
                val skills = (0 until (arr?.length() ?: 0)).mapNotNull { i ->
                    val o = arr?.optJSONObject(i) ?: return@mapNotNull null
                    val id = o.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    AgentSkillOption(id, o.optString("name").ifBlank { id }, o.optString("description"), o.optBoolean("enabled", false))
                }.sortedBy { it.name.lowercase() }
                updateSync { state -> state.copy(skillCatalog = skills) }
            }
        }
        client.onMessage = { type, payload, _ ->
            runOnMain { handleMessage(type, payload) }
        }
        client.onMcpListForAgent = { payload ->
            runOnMain {
                val agentId = payload.optString("agentId")
                if (agentId.isBlank() || agentId == _uiState.selectedAgentId) {
                    val servers = BuiltInTools.parseServers(payload)
                    updateSync { state -> state.copy(attachedMcpServerIds = servers.map { it.id }.toSet()) }
                }
            }
        }
        client.onMcpAttached = { _ -> runOnMain { fetchMcpForAgent(_uiState.selectedAgentId) } }
        client.onMcpDetached = { _ -> runOnMain { fetchMcpForAgent(_uiState.selectedAgentId) } }
        client.onAgentsList = { payload ->
            runOnMain {
                val agents = mutableListOf<AgentItem>()
                val arr = payload.optJSONArray("agents")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val a = arr.optJSONObject(i) ?: continue
                        val rawConfig = a.optString("configJson", "{}")
                        val (migratedConfig, changed) = migrateConfigTools(rawConfig)
                        val agentId = a.optString("id", "")
                        if (changed) {
                            bridgeClient?.sendAgentUpdate(agentId, null, null, migratedConfig, null, null)
                        }
                        agents.add(
                            AgentItem(
                                id = agentId,
                                name = a.optString("name", ""),
                                description = a.optString("description", ""),
                                instructions = a.optString("instructions", ""),
                                configJson = migratedConfig,
                                approvalMode = a.optString("approvalMode", "ask_first"),
                                enabled = a.optBoolean("enabled", true),
                            ),
                        )
                    }
                }
                val selected = agents.find { it.id == _uiState.selectedAgentId }?.id
                    ?: agents.firstOrNull()?.id ?: _uiState.selectedAgentId
                updateSync { state -> state.copy(agents = agents, selectedAgentId = selected, isLoading = false, error = null) }
                if (agents.isNotEmpty()) {
                    fetchSkillsForAgent(selected)
                    fetchMcpForAgent(selected)
                }
            }
        }
        client.onAgentDetail = { payload ->
            runOnMain {
                val agent = payload.optJSONObject("agent")
                if (agent != null) {
                    updateSync { state ->
                        state.copy(
                            agents = state.agents.map { a ->
                                if (a.id == agent.optString("id", "")) {
                                    val (migrated, _) = migrateConfigTools(agent.optString("configJson", a.configJson))
                                    a.copy(
                                        name = agent.optString("name", a.name),
                                        instructions = agent.optString("instructions", a.instructions),
                                        configJson = migrated,
                                        approvalMode = agent.optString("approvalMode", a.approvalMode),
                                        enabled = agent.optBoolean("enabled", a.enabled),
                                    )
                                } else a
                            },
                            isLoading = false,
                            error = null,
                        )
                    }
                }
            }
        }
        client.onAgentUpdated = { payload ->
            runOnMain {
                val mine = awaitingSave
                awaitingSave = false
                updateSync { state ->
                    when {
                        !mine -> state.copy(isLoading = false, error = null)
                        payload.optBoolean("ok", false) -> state.copy(isLoading = false, error = null, saveConfirmed = state.saveConfirmed + 1, saveError = null)
                        else -> state.copy(isLoading = false, saveError = saveFailure(payload.optString("reason")))
                    }
                }
                fetchAgents()
            }
        }
        client.onSkillsListForAgent = { payload ->
            runOnMain {
                // A late reply for the previously opened agent must not replace this agent's skills.
                val forAgent = payload.optString("agentId")
                if (forAgent.isNotBlank() && forAgent != _uiState.selectedAgentId) return@runOnMain
                val ids = mutableSetOf<String>()
                val arr = payload.optJSONArray("skills")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val s = arr.optJSONObject(i) ?: continue
                        val id = s.optString("id", "")
                        if (id.isNotEmpty()) ids.add(id)
                    }
                }
                updateSync { state -> state.copy(attachedSkillIds = ids, isLoading = false) }
            }
        }
        client.onSkillsAttached = { payload ->
            runOnMain {
                val skillId = payload.optString("skillId", "")
                if (skillId.isNotEmpty()) {
                    updateSync { state -> state.copy(attachedSkillIds = state.attachedSkillIds + skillId) }
                }
            }
        }
        client.onSkillsDetached = { payload ->
            runOnMain {
                val skillId = payload.optString("skillId", "")
                if (skillId.isNotEmpty()) {
                    updateSync { state -> state.copy(attachedSkillIds = state.attachedSkillIds - skillId) }
                }
            }
        }
        client.onError = { code, message, _ ->
            runOnMain { updateSync { state -> state.copy(error = "bridge error $code: $message", isLoading = false) } }
        }
        client.onDisconnected = {
            // Connection loss is shown once, app-wide, by the connection banner — not as a raw error here.
            runOnMain { updateSync { state -> state.copy(isLoading = false) } }
        }
    }

    fun fetchAgents() {
        updateOnMain { state -> state.copy(isLoading = true, error = null) }
        bridgeClient?.sendAgentsList() ?: Log.w(TAG, "fetchAgents: not connected")
    }

    fun selectAgent(agentId: String) {
        updateOnMain { state -> state.copy(selectedAgentId = agentId, attachedSkillIds = emptySet(), attachedMcpServerIds = emptySet(), isLoading = true) }
        fetchSkillsForAgent(agentId)
        fetchMcpForAgent(agentId)
    }

    fun fetchMcpForAgent(agentId: String) {
        bridgeClient?.sendMcpListForAgent(agentId) ?: Log.w(TAG, "fetchMcpForAgent: not connected")
    }

    internal fun handleMessage(type: String, payload: JSONObject) {
        when (type) {
            "mcp.servers" -> updateSync { state -> state.copy(mcpServers = BuiltInTools.parseServers(payload)) }
            "agents.created" -> onMutationResult(AgentFrames.parseCreated(payload))
            "agents.deleted" -> onMutationResult(AgentFrames.parseDeleted(payload))
            "models.list" -> {
                val providers = ModelCatalog.parse(payload)
                updateSync { state ->
                    state.copy(
                        modelProviders = providers,
                        modelsLoading = false,
                        // Errors are per provider (shown in each section), not top-level.
                        modelsError = null,
                    )
                }
            }
        }
    }

    /** Request the provider model catalogue for the model picker (design §4.2). */
    fun fetchModels() {
        val client = bridgeClient
        if (client == null) {
            updateOnMain { it.copy(modelsLoading = false, modelsError = "Your agents are starting. Try again in a moment.") }
            return
        }
        updateOnMain { it.copy(modelsLoading = true, modelsError = null) }
        client.sendModelsList()
        try {
            configIoExecutor.schedule({
                updateOnMain { state ->
                    if (state.modelsLoading) state.copy(modelsLoading = false, modelsError = "The model list did not load. Try again.") else state
                }
            }, 15, TimeUnit.SECONDS)
        } catch (_: Exception) { /* executor shut down */ }
    }

    /**
     * Attach a built-in tool server with its full tool grant (write tools included,
     * which still ask per call/task) or detach it (design §4.1).
     */
    fun setMcpAttached(agentId: String, serverId: String, attach: Boolean) {
        val client = bridgeClient ?: return Unit.also { Log.w(TAG, "setMcpAttached: not connected") }
        if (attach) client.sendMcpAttach(agentId, serverId, BuiltInTools.toolsToGrant(serverId, _uiState.mcpServers))
        else client.sendMcpDetach(agentId, serverId)
    }

    /** Set while this screen waits for its own `agents.updated` (other updates are broadcasts). */
    private var awaitingSave = false

    private fun saveFailure(reason: String): String = when (reason) {
        "DESCRIPTION_TOO_LONG" -> "Not saved: the description is longer than 300 characters."
        "INVALID_AGENT_CONFIG" -> "Not saved: the model or settings are not valid."
        "AGENT_NOT_FOUND" -> "Not saved: this agent no longer exists."
        "" -> "Not saved. Try again."
        else -> "Not saved: $reason"
    }

    fun fetchSkillsForAgent(agentId: String) {
        bridgeClient?.sendSkillsListForAgent(agentId) ?: Log.w(TAG, "fetchSkillsForAgent: not connected")
    }

    fun updateAgent(
        agentId: String,
        name: String? = null,
        instructions: String? = null,
        configJson: String? = null,
        approvalMode: String? = null,
        enabled: Boolean? = null,
        description: String? = null,
    ) {
        val client = bridgeClient
        if (client == null) {
            Log.w(TAG, "updateAgent: not connected")
            updateOnMain { state -> state.copy(saveError = "Not saved: your agents are starting. Try again in a moment.") }
            return
        }
        awaitingSave = true
        updateOnMain { state -> state.copy(isLoading = true, saveError = null) }
        client.sendAgentUpdate(agentId, name, instructions, configJson, approvalMode, enabled, description)
    }

    /** Send `agents.create`; the outcome lands in [AgentUiState.mutation]. */
    fun createAgent(form: AgentCreateForm) {
        if (_uiState.mutation.inFlight || !form.isValid) return
        startMutation { client -> client.sendAgentCreate(form.toPayload()) }
    }

    /** Send `agents.delete`; the outcome lands in [AgentUiState.mutation]. */
    fun deleteAgent(agentId: String) {
        if (_uiState.mutation.inFlight || agentId.isBlank()) return
        startMutation { client -> client.sendAgentDelete(agentId) }
    }

    /** Forget a shown failure, e.g. after the owner edits the offending field. */
    fun clearMutationFailure() {
        if (_uiState.mutation.failureReason != null) {
            updateOnMain { state -> state.copy(mutation = state.mutation.copy(failureReason = null)) }
        }
    }

    private fun startMutation(send: (BridgeClient) -> String) {
        val client = bridgeClient?.takeIf { it.isConnected() }
        if (client == null) {
            updateOnMain { state -> state.copy(mutation = AgentMutationState(failureReason = MUTATION_NOT_CONNECTED)) }
            return
        }
        val requestId = send(client)
        updateOnMain { state -> state.copy(mutation = AgentMutationState(pendingRequestId = requestId)) }
        try {
            configIoExecutor.schedule({
                updateOnMain { state ->
                    if (state.mutation.pendingRequestId == requestId) {
                        state.copy(mutation = AgentMutationState(failureReason = MUTATION_TIMEOUT))
                    } else state
                }
            }, 15, TimeUnit.SECONDS)
        } catch (_: Exception) { /* executor shut down */ }
    }

    /** Created/deleted frames are broadcast: refresh the list for any of them, settle only our own request. */
    private fun onMutationResult(result: AgentMutationResult) {
        _uiState.mutation.settle(result)?.let { settled -> updateSync { state -> state.copy(mutation = settled) } }
        if (result !is AgentMutationResult.Failed) fetchAgents()
    }

    fun toggleSkill(agentId: String, skillId: String, attach: Boolean) {
        if (attach) {
            bridgeClient?.let { it.send("skills.attach", JSONObject().put("agentId", agentId).put("skillId", skillId)) }
        } else {
            bridgeClient?.let { it.send("skills.detach", JSONObject().put("agentId", agentId).put("skillId", skillId)) }
        }
    }

    fun disconnect() {
        bridgeClient?.disconnect()
        bridgeClient = null
    }

    private fun readConfig(): Pair<Int, String> {
        var port = DEFAULT_BRIDGE_PORT
        var token = DEFAULT_DEV_TOKEN
        context?.filesDir?.let { dir ->
            try {
                val json = JSONObject(java.io.File(dir, "bridge_auth.json").readText())
                port = json.optInt("port", DEFAULT_BRIDGE_PORT)
                token = json.optString("token", DEFAULT_DEV_TOKEN).takeIf { it.isNotEmpty() } ?: DEFAULT_DEV_TOKEN
            } catch (_: Exception) { /* defaults */ }
        }
        return port to token
    }

    companion object {
        const val MUTATION_NOT_CONNECTED = "NOT_CONNECTED"
        const val MUTATION_TIMEOUT = "TIMEOUT"

        @JvmStatic
        fun create(context: Context): AgentViewModel {
            return AgentViewModel(null, context)
        }

        @JvmStatic
        fun createForTest(bridgeClient: BridgeClient): AgentViewModel {
            return AgentViewModel(bridgeClient, null)
        }
    }
}
