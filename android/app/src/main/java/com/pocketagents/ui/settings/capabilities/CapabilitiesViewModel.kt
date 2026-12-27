package com.pocketagents.ui.settings.capabilities

import android.content.Context
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.readBridgeConfig
import com.pocketagents.ui.runOnMainThread
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executor
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Settings › Connections & abilities › Skills and Settings › MCP (settings-skills-mcp-spec §2–§5).
 *
 * Owns one bridge session for both tabs and their pushed pages. Global
 * switches apply immediately (spec §3.3). Bridge replies carry no request id,
 * so requests whose reply needs context (upserts, deletes, updates) are kept in
 * FIFO order here. MCP tokens pass through [testServer]/[saveServer]/
 * [replaceToken] straight into a frame and are never kept in UI state.
 */
class CapabilitiesViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
    private val io: Executor,
) {
    private val _state = MutableStateFlow(CapabilitiesUiState())
    val state: StateFlow<CapabilitiesUiState> = _state.asStateFlow()
    private var generation = 0L
    private var connected = false

    private sealed class Upsert {
        /** [appId] set: added from the Connections directory, not from the add-server page. */
        data class Add(val name: String, val token: String?, val agentIds: Set<String>, val signIn: Boolean = false, val appId: String? = null) : Upsert()
        data class Update(val previous: McpServerRowUi, val notice: String? = null) : Upsert()
    }

    private val pendingUpserts = ArrayDeque<Upsert>()
    private val pendingDeletes = ArrayDeque<String>()
    private val pendingTokens = ArrayDeque<String>()
    /** Skill being updated in place: resolve → install of just that name. */
    private var updatingSkillId: String? = null

    private fun update(fn: (CapabilitiesUiState) -> CapabilitiesUiState) {
        _state.value = fn(_state.value)
    }

    // ------------------------------------------------------------ connection

    fun connect() {
        val gen = ++generation
        update { it.copy(connection = "connecting") }
        val existing = transport
        if (existing != null && context == null) {
            wire(existing, gen)
            existing.connect()
            return
        }
        transport?.disconnect()
        transport = null
        io.execute {
            val (port, token) = readBridgeConfig(context)
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                val client = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                transport = client
                wire(client, gen)
                client.connect()
            }
        }
    }

    private fun wire(client: BridgeTransport, gen: Long) {
        client.onReady = {
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                connected = true
                update { it.copy(connection = "connected") }
                client.send("agents.list", JSONObject())
                client.send("skills.list", JSONObject())
                client.send("mcp.list", JSONObject())
                client.send("mail.status", JSONObject())
                client.send("setup.changes.list", JSONObject())
                _state.value.skillDetailId?.let { client.send("skills.get", JSONObject().put("skillId", it)) }
            }
        }
        client.onMessage = { type, payload, _ ->
            runOnMainThread { if (gen == generation) handleFrame(type, payload) }
        }
        // BridgeClient routes these frame types to dedicated callbacks instead of onMessage.
        (client as? BridgeClient)?.let { bc ->
            val forward = { type: String -> { payload: JSONObject -> runOnMainThread { if (gen == generation) handleFrame(type, payload) } } }
            bc.onAgentsList = forward("agents.list")
            // BridgeClient hands `skills.list` to its own callback, not onMessage: without this the
            // Skills page stayed on "Loading skills…".
            bc.onSkillsList = forward("skills.list")
            bc.onSkillsAttached = forward("skills.attached")
            bc.onSkillsDetached = forward("skills.detached")
            bc.onMcpListForAgent = forward("mcp.listForAgent_result")
            bc.onMcpAttached = forward("mcp.attached")
            bc.onMcpDetached = forward("mcp.detached")
        }
        client.onError = { _, message, retryable ->
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                if (!retryable) onLost(message.ifBlank { "Lost the connection to your agents." })
            }
        }
        client.onDisconnected = {
            runOnMainThread { if (gen == generation) onLost("Lost the connection to your agents.") }
        }
    }

    private fun onLost(message: String) {
        connected = false
        pendingUpserts.clear()
        pendingDeletes.clear()
        pendingTokens.clear()
        updatingSkillId = null
        update { s ->
            s.copy(
                connection = "disconnected",
                skillAdd = if (s.skillAdd.busy) s.skillAdd.copy(phase = if (s.skillAdd.preview != null) SkillAddPhase.PREVIEW else SkillAddPhase.IDLE, error = message) else s.skillAdd,
                mcpAdd = if (s.mcpAdd.busy) s.mcpAdd.copy(phase = McpAddPhase.FAILED, error = message) else s.mcpAdd,
                skillBusy = emptySet(),
                mcpBusy = emptySet(),
                skillDetailLoading = false,
                skillUpdates = s.skillUpdates.mapValues { (_, u) -> u.copy(checking = false, updating = false) },
                probes = s.probes.filterValues { it.state != ProbeState.CHECKING },
                mail = if (s.mail.busy) s.mail.copy(busy = false, error = message) else s.mail,
            )
        }
    }

    fun disconnect() {
        ++generation
        connected = false
        transport?.disconnect()
        transport = null
    }

    private fun send(type: String, payload: JSONObject = JSONObject()): Boolean {
        val client = transport
        if (client == null || !connected) return false
        client.send(type, payload)
        return true
    }

    // ------------------------------------------------------------ frames

    /** Visible for tests: apply one runtime frame and its follow-up requests. */
    fun handleFrame(type: String, payload: JSONObject) {
        when (type) {
            "mail.status" -> {
                update {
                    it.copy(mail = it.mail.copy(
                        loaded = true,
                        connected = payload.optBoolean("connected", false),
                        address = payload.optString("address", ""),
                        imapHost = payload.optString("imapHost", ""),
                        smtpHost = payload.optString("smtpHost", ""),
                    ))
                }
                return
            }
            "mail.connected" -> {
                if (payload.optBoolean("ok", false)) {
                    update { it.copy(mail = it.mail.copy(busy = false, error = null, notice = "Mail connected. The app password is stored encrypted on this phone.")) }
                    send("mail.status")
                } else {
                    val message = payload.optString("message", "").ifBlank { "Couldn't connect the mail account." }
                    update { it.copy(mail = it.mail.copy(busy = false, notice = null, error = message)) }
                }
                return
            }
            "mail.disconnected" -> {
                update { it.copy(mail = it.mail.copy(busy = false, error = null, notice = "Mail disconnected. The app password was deleted.")) }
                send("mail.status")
                return
            }
            "skills.resolved" -> if (updatingSkillId != null) {
                continueSkillUpdate(payload)
                return
            }
            "skills.installed" -> if (updatingSkillId != null) {
                finishSkillUpdate(payload)
                return
            }
            "mcp.server_upserted" -> {
                onServerUpserted(payload)
                return
            }
            "mcp.deleted" -> {
                onServerDeleted(payload)
                return
            }
            "mcp.token_set" -> {
                val serverId = pendingTokens.removeFirstOrNull() ?: payload.optString("serverId")
                if (payload.optBoolean("ok", false)) {
                    update { it.copy(mcpNotice = "Token saved. It is stored encrypted and never shown again.", mcpBusy = it.mcpBusy - serverId) }
                    probe(serverId)
                } else {
                    update { it.copy(mcpError = "Couldn't save the token.", mcpBusy = it.mcpBusy - serverId) }
                }
                return
            }
            "mcp.oauth.started" -> {
                val serverId = payload.optString("serverId")
                val url = payload.optStringOrNull("authorizationUrl")
                if (payload.optBoolean("ok", false) && url != null) {
                    update { it.copy(mcpBusy = it.mcpBusy - serverId, oauthLaunch = McpOAuthLaunch(serverId, url)) }
                } else {
                    update { it.copy(mcpBusy = it.mcpBusy - serverId, mcpError = "Couldn't start the sign-in: ${mcpErrorMessage(payload.optString("error"))}") }
                }
                return
            }
            "mcp.oauth.signed_out" -> {
                val serverId = payload.optString("serverId")
                update { it.copy(mcpBusy = it.mcpBusy - serverId, mcpNotice = "Signed out. The stored sign-in was deleted.", probes = it.probes - serverId) }
                send("mcp.list")
                return
            }
            "mcp.attached", "mcp.detached" -> {
                val agentId = payload.optString("agentId")
                if (!payload.optBoolean("ok", false)) update { it.copy(mcpError = "Couldn't change which agents use this server.") }
                if (agentId.isNotBlank()) send("mcp.listForAgent", JSONObject().put("agentId", agentId))
                else _state.value.agents.forEach { send("mcp.listForAgent", JSONObject().put("agentId", it.id)) }
                return
            }
            "setup.changed" -> {
                // An agent changed its setup (or a change was undone): every list may be stale.
                send("setup.changes.list")
                send("skills.list")
                send("mcp.list")
                refreshSkillDetail()
                return
            }
            "skills.attached", "skills.detached" -> {
                refreshSkillDetail()
                send("skills.list")
                return
            }
        }
        val before = _state.value
        update { CapabilitiesReducer.reduce(it, type, payload) }
        // Follow-ups that need the bridge.
        when (type) {
            "mcp.servers" -> _state.value.servers
                .filter { it.isRemote && it.enabled && it.id !in _state.value.probes }
                .forEach { probe(it.id) }
            "skills.installed" -> if (payload.optBoolean("ok", false)) send("skills.list")
            "skills.enabled_changed" -> send("skills.list")
            "skills.deleted" -> if (payload.optBoolean("ok", false)) send("skills.list")
            "skills.rolled_back" -> if (payload.optBoolean("ok", false)) {
                refreshSkillDetail()
                send("skills.list")
            }
            "agents.list" -> if (before.agents.isEmpty() && _state.value.agents.isNotEmpty()) requestServerAgents()
        }
    }

    // ------------------------------------------------------------ R6 changes made by agents

    fun refreshAgentChanges() {
        if (!send("setup.changes.list")) update { it.copy(changesError = NOT_CONNECTED) }
    }

    fun undoAgentChange(id: String) {
        if (id in _state.value.changeBusy) return
        update { it.copy(changeBusy = it.changeBusy + id, changesNotice = null, changesError = null) }
        if (!send("setup.changes.undo", JSONObject().put("id", id))) update { it.copy(changeBusy = it.changeBusy - id, changesError = NOT_CONNECTED) }
    }

    fun dismissChangesMessages() {
        update { it.copy(changesNotice = null, changesError = null) }
    }

    // ------------------------------------------------------------ skills

    fun refreshSkills() {
        if (!send("skills.list")) update { it.copy(skillsError = NOT_CONNECTED) }
        send("agents.list")
    }

    fun openSkill(skillId: String) {
        update { s ->
            s.copy(
                skillDetailId = skillId,
                skillDetail = s.skillDetail?.takeIf { it.id == skillId },
                skillDetailLoading = true,
            )
        }
        if (!send("skills.get", JSONObject().put("skillId", skillId))) update { it.copy(skillDetailLoading = false) }
    }

    fun closeSkill() {
        update { it.copy(skillDetailId = null, skillDetail = null, skillDetailLoading = false) }
    }

    private fun refreshSkillDetail() {
        _state.value.skillDetailId?.let { send("skills.get", JSONObject().put("skillId", it)) }
    }

    fun setSkillEnabled(skillId: String, enabled: Boolean) {
        if (!connected) {
            update { it.copy(skillsError = NOT_CONNECTED) }
            return
        }
        update { s ->
            s.copy(
                skills = s.skills.map { if (it.id == skillId) it.copy(enabled = enabled) else it },
                skillDetail = s.skillDetail?.let { if (it.id == skillId) it.copy(enabled = enabled) else it },
                skillBusy = s.skillBusy + skillId,
                skillsError = null,
            )
        }
        send("skills.setEnabled", JSONObject().put("skillId", skillId).put("enabled", enabled))
    }

    fun setSkillAttached(skillId: String, agentId: String, attached: Boolean) {
        if (!connected) {
            update { it.copy(skillsError = NOT_CONNECTED) }
            return
        }
        update { s ->
            s.copy(skillDetail = s.skillDetail?.let { d ->
                if (d.id != skillId) d else d.copy(agentIds = if (attached) d.agentIds + agentId else d.agentIds - agentId)
            })
        }
        send(if (attached) "skills.attach" else "skills.detach", JSONObject().put("agentId", agentId).put("skillId", skillId))
    }

    fun rollbackSkill(skillId: String, version: Int) {
        if (!connected) {
            update { it.copy(skillsError = NOT_CONNECTED) }
            return
        }
        update { it.copy(skillBusy = it.skillBusy + skillId, skillsError = null) }
        send("skills.rollback", JSONObject().put("skillId", skillId).put("version", version))
    }

    fun deleteSkill(skillId: String) {
        if (!connected) {
            update { it.copy(skillsError = NOT_CONNECTED) }
            return
        }
        update { it.copy(skillBusy = it.skillBusy + skillId, skillsError = null) }
        send("skills.delete", JSONObject().put("skillId", skillId))
    }

    fun checkSkillUpdate(skillId: String) {
        if (!connected) {
            update { it.copy(skillsError = NOT_CONNECTED) }
            return
        }
        update { it.copy(skillUpdates = it.skillUpdates + (skillId to SkillUpdateUi(checking = true))) }
        send("skills.checkUpdate", JSONObject().put("skillId", skillId))
    }

    /** Re-resolve the stored source, then install just this skill's name (the old version stays for rollback). */
    fun updateSkill(skillId: String) {
        val row = _state.value.skill(skillId) ?: return
        if (!connected || updatingSkillId != null || _state.value.skillAdd.busy) return
        updatingSkillId = skillId
        update { it.copy(skillUpdates = it.skillUpdates + (skillId to (it.skillUpdates[skillId] ?: SkillUpdateUi()).copy(updating = true, error = null))) }
        send("skills.resolve", JSONObject().put("url", row.source))
    }

    private fun continueSkillUpdate(payload: JSONObject) {
        val skillId = updatingSkillId ?: return
        val row = _state.value.skill(skillId)
        val error = payload.optStringOrNull("error")
        val item = CapabilitiesReducer.parsePreview(payload).items.firstOrNull { it.name == row?.name && it.valid }
        if (row == null || error != null || item == null) {
            updatingSkillId = null
            setUpdateError(skillId, if (error != null) skillErrorMessage(error) else "The source no longer has this skill.")
            return
        }
        send(
            "skills.install",
            JSONObject()
                .put("source", payload.optString("source"))
                .put("ref", payload.optString("ref"))
                .apply { payload.optStringOrNull("sha")?.let { put("sha", it) } }
                .put("names", JSONArray().put(row.name))
                .put("agentIds", JSONArray()),
        )
    }

    private fun finishSkillUpdate(payload: JSONObject) {
        val skillId = updatingSkillId ?: return
        updatingSkillId = null
        if (!payload.optBoolean("ok", false)) {
            setUpdateError(skillId, skillErrorMessage(payload.optString("error")))
            return
        }
        val name = _state.value.skill(skillId)?.name ?: "skill"
        update { it.copy(skillUpdates = it.skillUpdates - skillId, skillsNotice = "Updated $name. The previous version is kept for roll back.") }
        refreshSkillDetail()
        send("skills.list")
    }

    private fun setUpdateError(skillId: String, message: String) {
        update { it.copy(skillUpdates = it.skillUpdates + (skillId to (it.skillUpdates[skillId] ?: SkillUpdateUi()).copy(updating = false, error = message))) }
    }

    fun startSkillAdd(agentIds: Set<String> = emptySet()) {
        update { it.copy(skillAdd = SkillAddUi(agentIds = agentIds)) }
    }

    fun resolveSkillLink(input: String) {
        validateSkillLink(input)?.let { msg ->
            update { it.copy(skillAdd = it.skillAdd.copy(phase = SkillAddPhase.IDLE, error = msg, preview = null)) }
            return
        }
        beginResolve(JSONObject().put("url", input.trim()))
    }

    fun resolvePastedSkill(text: String) {
        validatePastedSkill(text)?.let { msg ->
            update { it.copy(skillAdd = it.skillAdd.copy(phase = SkillAddPhase.IDLE, error = msg, preview = null)) }
            return
        }
        beginResolve(JSONObject().put("content", text.trim() + "\n"))
    }

    private fun beginResolve(payload: JSONObject) {
        if (!connected || updatingSkillId != null) {
            update { it.copy(skillAdd = it.skillAdd.copy(error = if (connected) "Wait for the update to finish." else NOT_CONNECTED)) }
            return
        }
        update { it.copy(skillAdd = it.skillAdd.copy(phase = SkillAddPhase.RESOLVING, error = null, preview = null, picks = emptySet())) }
        send("skills.resolve", payload)
    }

    fun toggleSkillPick(name: String) {
        update { s ->
            val item = s.skillAdd.preview?.items?.firstOrNull { it.name == name }
            if (item == null || !item.selectable) s
            else s.copy(skillAdd = s.skillAdd.copy(picks = if (name in s.skillAdd.picks) s.skillAdd.picks - name else s.skillAdd.picks + name))
        }
    }

    fun toggleSkillAddAgent(agentId: String) {
        update { s -> s.copy(skillAdd = s.skillAdd.copy(agentIds = if (agentId in s.skillAdd.agentIds) s.skillAdd.agentIds - agentId else s.skillAdd.agentIds + agentId)) }
    }

    fun backToSkillLink() {
        update { it.copy(skillAdd = SkillAddUi(agentIds = it.skillAdd.agentIds)) }
    }

    fun installPickedSkills() {
        val add = _state.value.skillAdd
        val preview = add.preview ?: return
        if (add.picks.isEmpty() || add.busy) return
        if (!connected) {
            update { it.copy(skillAdd = it.skillAdd.copy(error = NOT_CONNECTED)) }
            return
        }
        update { it.copy(skillAdd = it.skillAdd.copy(phase = SkillAddPhase.INSTALLING, error = null)) }
        send(
            "skills.install",
            JSONObject()
                .put("source", preview.source)
                .put("ref", preview.ref)
                .apply { preview.sha?.let { put("sha", it) } }
                .put("names", JSONArray(preview.items.filter { it.name in add.picks }.map { it.name }))
                .put("agentIds", JSONArray(add.agentIds.toList())),
        )
    }

    fun finishSkillAdd() {
        update { it.copy(skillAdd = SkillAddUi()) }
    }

    fun dismissSkillsMessages() {
        update { it.copy(skillsNotice = null, skillsError = null) }
    }

    // ------------------------------------------------------------ MCP

    fun refreshServers() {
        if (!send("mcp.list")) {
            update { it.copy(mcpError = NOT_CONNECTED) }
            return
        }
        update { it.copy(probes = emptyMap()) } // re-check every enabled server
        send("agents.list")
    }

    fun probe(serverId: String) {
        if (send("mcp.probe", JSONObject().put("serverId", serverId))) {
            update { it.copy(probes = it.probes + (serverId to McpProbeUi(ProbeState.CHECKING, tools = it.probes[serverId]?.tools.orEmpty()))) }
        }
    }

    fun openServer(serverId: String) {
        val row = _state.value.server(serverId)
        if (row != null && row.enabled) probe(serverId)
        requestServerAgents()
    }

    private fun requestServerAgents() {
        _state.value.agents.forEach { send("mcp.listForAgent", JSONObject().put("agentId", it.id)) }
    }

    private fun upsertPayload(row: McpServerRowUi): JSONObject = JSONObject()
        .put("id", row.id)
        .put("name", row.name)
        .put("kind", row.kind)
        .put("transport", row.transport)
        .apply { row.url?.let { put("url", it) } }
        .put("enabled", row.enabled)
        .put("auth", row.auth)
        .put("allowedTools", JSONArray(row.allowedTools))
        .apply {
            row.envJson?.let { put("envJson", it) }
            row.command?.let { put("command", it) }
            if (row.args.isNotEmpty()) put("args", JSONArray(row.args))
        }

    private fun applyServerChange(serverId: String, notice: String? = null, change: (McpServerRowUi) -> McpServerRowUi) {
        val previous = _state.value.server(serverId) ?: return
        if (!connected) {
            update { it.copy(mcpError = NOT_CONNECTED) }
            return
        }
        val next = change(previous)
        update { s -> s.copy(servers = s.servers.map { if (it.id == serverId) next else it }, mcpBusy = s.mcpBusy + serverId, mcpError = null) }
        pendingUpserts.addLast(Upsert.Update(previous, notice))
        send("mcp.upsert", upsertPayload(next))
    }

    fun setServerEnabled(serverId: String, enabled: Boolean) {
        applyServerChange(serverId) { it.copy(enabled = enabled) }
        if (!enabled) update { it.copy(probes = it.probes - serverId) }
    }

    fun setToolAllowed(serverId: String, tool: String, allow: Boolean) {
        val row = _state.value.server(serverId) ?: return
        val discovered = _state.value.probes[serverId]?.tools?.map { it.name }.orEmpty()
        val next = nextAllowedTools(row.allowedTools, discovered, tool, allow)
        if (next == null) {
            update { it.copy(mcpError = "Keep at least one tool on. To stop every tool, turn the server off.") }
            return
        }
        applyServerChange(serverId) { it.copy(allowedTools = next) }
    }

    fun setServerAttached(serverId: String, agentId: String, attach: Boolean) {
        if (!connected) {
            update { it.copy(mcpError = NOT_CONNECTED) }
            return
        }
        update { s ->
            val current = s.serverAgents[serverId].orEmpty()
            s.copy(serverAgents = s.serverAgents + (serverId to if (attach) current + agentId else current - agentId))
        }
        // Attaching grants the server's read tools only (spec §1); write tools are opted in per agent.
        send(if (attach) "mcp.attach" else "mcp.detach", JSONObject().put("agentId", agentId).put("serverId", serverId))
    }

    fun replaceToken(serverId: String, token: String) {
        val trimmed = token.trim()
        val row = _state.value.server(serverId) ?: return
        if (trimmed.isEmpty()) {
            update { it.copy(mcpError = "Paste a token first.") }
            return
        }
        if (!connected) {
            update { it.copy(mcpError = NOT_CONNECTED) }
            return
        }
        update { it.copy(mcpBusy = it.mcpBusy + serverId, mcpError = null) }
        pendingTokens.addLast(serverId)
        send("mcp.token", JSONObject().put("serverId", serverId).put("token", trimmed))
        if (row.auth != "token") applyServerChange(serverId) { it.copy(auth = "token", hasToken = true) }
    }

    /** Browser sign-in: the runtime answers with the page to open (`mcp.oauth.started`). */
    fun signIn(serverId: String) {
        if (!connected) {
            update { it.copy(mcpError = NOT_CONNECTED) }
            return
        }
        update { it.copy(mcpBusy = it.mcpBusy + serverId, mcpError = null, mcpNotice = null) }
        send("mcp.oauth.start", JSONObject().put("serverId", serverId))
    }

    /** The screen opened (or could not open) the sign-in page. */
    fun oauthLaunched(opened: Boolean) {
        update { it.copy(oauthLaunch = null, mcpError = if (opened) it.mcpError else "No browser could open the sign-in page.") }
    }

    /** Outcome of the redirect the runtime finished (see [McpOAuthRelay]). */
    fun onOAuthResult(result: McpOAuthRelay.Result) {
        val serverId = result.serverId
        if (result.ok && serverId != null) {
            val name = _state.value.server(serverId)?.name ?: "the server"
            update { it.copy(mcpNotice = "Signed in to $name. The sign-in is stored encrypted on this phone.", mcpError = null, probes = it.probes - serverId) }
            if (send("mcp.list")) probe(serverId)
        } else {
            update { it.copy(mcpError = mcpErrorMessage(result.error ?: "MCP_OAUTH_FAILED")) }
        }
    }

    fun signOut(serverId: String) {
        if (!connected) {
            update { it.copy(mcpError = NOT_CONNECTED) }
            return
        }
        update { it.copy(mcpBusy = it.mcpBusy + serverId, mcpError = null) }
        send("mcp.oauth.signout", JSONObject().put("serverId", serverId))
    }

    fun deleteServer(serverId: String) {
        if (!connected) {
            update { it.copy(mcpError = NOT_CONNECTED) }
            return
        }
        update { it.copy(mcpBusy = it.mcpBusy + serverId, mcpError = null) }
        pendingDeletes.addLast(serverId)
        send("mcp.delete", JSONObject().put("serverId", serverId))
    }

    private fun onServerDeleted(payload: JSONObject) {
        val serverId = pendingDeletes.removeFirstOrNull() ?: return
        if (payload.optBoolean("ok", false)) {
            val removed = _state.value.server(serverId)
            val name = removed?.name ?: "server"
            update { s ->
                s.copy(
                    servers = s.servers.filterNot { it.id == serverId },
                    probes = s.probes - serverId,
                    serverAgents = s.serverAgents - serverId,
                    mcpBusy = s.mcpBusy - serverId,
                    mcpNotice = if (removed?.hasToken == true) "Removed $name and its stored token" else "Removed $name",
                )
            }
            send("mcp.list")
        } else {
            update { it.copy(mcpBusy = it.mcpBusy - serverId, mcpError = "Couldn't remove the server.") }
        }
    }

    /**
     * One tap from the Connections directory: store the app's server (browser sign-in) and
     * start the sign-in. An app that is already stored just signs in again.
     */
    fun connectApp(app: ConnectionApp) {
        val s = _state.value
        if (!connected || !s.serversLoaded) {
            update { it.copy(mcpError = NOT_CONNECTED) }
            return
        }
        connectionServer(app, s.servers)?.let { row ->
            if (row.auth == "oauth") signIn(row.id) else update { it.copy(mcpError = "${row.name} is already added with a token. Open it to change the sign-in.") }
            return
        }
        if (app.id in s.connecting) return
        val name = connectionServerName(app, s.servers)
        update { it.copy(connecting = it.connecting + app.id, mcpError = null, mcpNotice = null) }
        pendingUpserts.addLast(Upsert.Add(name, null, emptySet(), signIn = true, appId = app.id))
        send(
            "mcp.upsert",
            JSONObject()
                .put("name", name)
                .put("kind", "remote")
                .put("transport", app.transport)
                .put("url", app.url)
                .put("enabled", true)
                .put("auth", "oauth")
                .put("allowedTools", JSONArray()),
        )
    }

    fun startServerAdd() {
        update { it.copy(mcpAdd = McpAddUi()) }
    }

    fun toggleServerAddAgent(agentId: String) {
        update { s -> s.copy(mcpAdd = s.mcpAdd.copy(agentIds = if (agentId in s.mcpAdd.agentIds) s.mcpAdd.agentIds - agentId else s.mcpAdd.agentIds + agentId)) }
    }

    /** `mcp.test` runs initialize + tools/list without storing anything. */
    fun testServer(draft: McpDraft, token: String) {
        val link = checkMcpLink(draft.url)
        if (link is McpLinkCheck.Error) {
            update { it.copy(mcpAdd = it.mcpAdd.copy(phase = McpAddPhase.FAILED, error = link.message, testedDraft = draft.fingerprint)) }
            return
        }
        if (draft.auth == "token" && token.isBlank()) {
            update { it.copy(mcpAdd = it.mcpAdd.copy(phase = McpAddPhase.FAILED, error = "Paste the token, or set sign-in to None.", testedDraft = draft.fingerprint)) }
            return
        }
        if (!connected) {
            update { it.copy(mcpAdd = it.mcpAdd.copy(phase = McpAddPhase.FAILED, error = NOT_CONNECTED)) }
            return
        }
        update { it.copy(mcpAdd = it.mcpAdd.copy(phase = McpAddPhase.TESTING, error = null, tools = emptyList(), testedDraft = draft.fingerprint, detectedTransport = null)) }
        val payload = JSONObject().put("url", (link as McpLinkCheck.Remote).url).put("transport", draft.transport)
        if (draft.auth == "token") payload.put("token", token.trim())
        send("mcp.test", payload)
    }

    /**
     * Save the draft. Without a passing test for this exact draft, [force] must
     * be true (the owner chose "Save anyway" after a failed test).
     */
    fun saveServer(draft: McpDraft, token: String, force: Boolean = false) {
        val s = _state.value
        val link = checkMcpLink(draft.url)
        val nameError = validateServerName(draft.name, s.servers)
        val error = when {
            link is McpLinkCheck.Error -> link.message
            nameError != null -> nameError
            draft.auth == "token" && token.isBlank() -> "Paste the token, or set sign-in to None."
            // A server that signs in by browser answers 401 until then: there is nothing to test yet.
            draft.auth != "oauth" && !force && !(s.mcpAdd.phase == McpAddPhase.TESTED && s.mcpAdd.testedDraft == draft.fingerprint) -> "Test the connection before saving."
            !connected -> NOT_CONNECTED
            else -> null
        }
        if (error != null) {
            update { it.copy(mcpAdd = it.mcpAdd.copy(error = error)) }
            return
        }
        val transport = when (draft.transport) {
            "sse" -> "sse"
            "streamable_http" -> "streamable_http"
            else -> s.mcpAdd.detectedTransport?.takeIf { it == "sse" || it == "streamable_http" } ?: "streamable_http"
        }
        update { it.copy(mcpAdd = it.mcpAdd.copy(phase = McpAddPhase.SAVING, error = null)) }
        val name = draft.name.trim()
        pendingUpserts.addLast(Upsert.Add(name, token.trim().takeIf { draft.auth == "token" && it.isNotEmpty() }, s.mcpAdd.agentIds, signIn = draft.auth == "oauth"))
        send(
            "mcp.upsert",
            JSONObject()
                .put("name", name)
                .put("kind", "remote")
                .put("transport", transport)
                .put("url", (link as McpLinkCheck.Remote).url)
                .put("enabled", true)
                .put("auth", draft.auth)
                .put("allowedTools", JSONArray()),
        )
    }

    private fun onServerUpserted(payload: JSONObject) {
        val pending = pendingUpserts.removeFirstOrNull() ?: run {
            send("mcp.list")
            return
        }
        // Older runtimes omit `ok`; a serverId means it was stored.
        val ok = payload.optBoolean("ok", payload.has("serverId"))
        val serverId = payload.optString("serverId")
        when (pending) {
            is Upsert.Add -> if (pending.appId != null) {
                update { it.copy(connecting = it.connecting - pending.appId, mcpError = if (ok && serverId.isNotBlank()) null else "Couldn't add ${pending.name}: ${mcpErrorMessage(payload.optString("error"))}") }
                if (ok && serverId.isNotBlank()) {
                    send("mcp.list")
                    signIn(serverId)
                }
            } else if (ok && serverId.isNotBlank()) {
                pending.token?.let { token ->
                    pendingTokens.addLast(serverId)
                    send("mcp.token", JSONObject().put("serverId", serverId).put("token", token))
                }
                pending.agentIds.forEach { agentId -> send("mcp.attach", JSONObject().put("agentId", agentId).put("serverId", serverId)) }
                update { it.copy(mcpAdd = McpAddUi(phase = McpAddPhase.DONE), mcpNotice = "Added ${pending.name}", mcpError = null) }
                send("mcp.list")
                if (pending.signIn) signIn(serverId)
            } else {
                update { it.copy(mcpAdd = it.mcpAdd.copy(phase = McpAddPhase.FAILED, error = mcpErrorMessage(payload.optString("error")))) }
            }
            is Upsert.Update -> {
                val id = pending.previous.id
                if (ok) {
                    update { it.copy(mcpBusy = it.mcpBusy - id, mcpNotice = pending.notice ?: it.mcpNotice) }
                    val row = _state.value.server(id)
                    if (row != null && row.enabled && _state.value.probes[id] == null) probe(id)
                } else {
                    update { s ->
                        s.copy(
                            servers = s.servers.map { if (it.id == id) pending.previous else it },
                            mcpBusy = s.mcpBusy - id,
                            mcpError = "Couldn't save the change: ${mcpErrorMessage(payload.optString("error"))}",
                        )
                    }
                }
            }
        }
    }

    fun finishServerAdd() {
        update { it.copy(mcpAdd = McpAddUi()) }
    }

    // ------------------------------------------------------------ mail

    /**
     * Check the account against both servers and store it (`mail.connect`). The password goes
     * straight into the frame; the runtime keeps it only after both servers accepted it.
     * [imap] and [smtp] are `host` or `host:port`, empty for Gmail.
     */
    fun connectMail(address: String, password: String, imap: String = "", smtp: String = "") {
        if (_state.value.mail.busy) return
        val a = address.trim()
        if (!Regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$").matches(a)) {
            update { it.copy(mail = it.mail.copy(error = "Enter your full email address.", notice = null)) }
            return
        }
        if (password.isBlank()) {
            update { it.copy(mail = it.mail.copy(error = "Enter the app password.", notice = null)) }
            return
        }
        val imapServer = parseMailServer(imap)
        val smtpServer = parseMailServer(smtp)
        if (imapServer == null || smtpServer == null) {
            update { it.copy(mail = it.mail.copy(error = "A mail server looks wrong. Use a name like imap.example.com, with :port if needed.", notice = null)) }
            return
        }
        val payload = JSONObject().put("address", a).put("password", password)
        if (imapServer.first.isNotEmpty()) payload.put("imapHost", imapServer.first)
        imapServer.second?.let { payload.put("imapPort", it) }
        if (smtpServer.first.isNotEmpty()) payload.put("smtpHost", smtpServer.first)
        smtpServer.second?.let { payload.put("smtpPort", it) }
        if (!send("mail.connect", payload)) {
            update { it.copy(mail = it.mail.copy(error = NOT_CONNECTED, notice = null)) }
            return
        }
        update { it.copy(mail = it.mail.copy(busy = true, error = null, notice = null)) }
    }

    fun disconnectMail() {
        if (_state.value.mail.busy) return
        if (!send("mail.disconnect")) {
            update { it.copy(mail = it.mail.copy(error = NOT_CONNECTED, notice = null)) }
            return
        }
        update { it.copy(mail = it.mail.copy(busy = true, error = null, notice = null)) }
    }

    fun dismissMailMessages() {
        update { it.copy(mail = it.mail.copy(error = null, notice = null)) }
    }

    fun dismissMcpMessages() {
        update { it.copy(mcpNotice = null, mcpError = null) }
    }

    companion object {
        const val NOT_CONNECTED = "Your agents are starting. Try again in a moment."

        private val sharedIo: ExecutorService by lazy {
            Executors.newSingleThreadExecutor { r -> Thread(r, "capabilities-io").apply { isDaemon = true } }
        }

        fun create(context: Context): CapabilitiesViewModel =
            CapabilitiesViewModel(null, context.applicationContext, sharedIo)

        fun createForTest(transport: BridgeTransport, io: Executor = Executor { it.run() }): CapabilitiesViewModel =
            CapabilitiesViewModel(transport, null, io)
    }
}
