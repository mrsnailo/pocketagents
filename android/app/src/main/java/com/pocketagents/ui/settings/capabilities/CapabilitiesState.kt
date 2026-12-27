package com.pocketagents.ui.settings.capabilities

import com.pocketagents.mcp.McpLink
import com.pocketagents.mcp.parseMcpLink
import com.pocketagents.skill.SkillLink
import com.pocketagents.skill.parseSkillLink
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

/*
 * Settings › Connections & abilities › Skills and Settings › MCP (design/settings-skills-mcp-spec.md §2–§5).
 * Pure state + frame reducer so every rule is covered by plain JVM tests.
 * Secrets never enter this state: MCP tokens live only in the composable that
 * collects them and in the outgoing frame.
 */

data class AgentRefUi(val id: String, val name: String)

// ---------------------------------------------------------------- Skills

data class SkillRowUi(
    val id: String,
    val name: String,
    val description: String,
    val source: String,
    val sourceRef: String? = null,
    val enabled: Boolean,
    val version: Int = 0,
    val agentCount: Int = 0,
    val requiredTools: List<String> = emptyList(),
    /** R6: the agent that wrote this skill (source `agent:<id>`). */
    val madeBy: String? = null,
) {
    val sourceLabel: String get() = skillSourceLabel(source, madeBy)
}

data class SkillVersionUi(val version: Int, val createdAt: Long, val sha: String? = null)

data class SkillDetailUi(
    val id: String,
    val name: String,
    val description: String,
    val source: String,
    val sourceRef: String? = null,
    val enabled: Boolean,
    val version: Int,
    val content: String,
    val versions: List<SkillVersionUi> = emptyList(),
    val agentIds: Set<String> = emptySet(),
    /** R6: the agent that wrote this skill. */
    val madeBy: String? = null,
)

data class ResolvedSkillUi(
    val name: String,
    val description: String,
    val version: String? = null,
    val requiredTools: List<String> = emptyList(),
    val hasScripts: Boolean = false,
    val valid: Boolean = true,
    val error: String? = null,
    val installed: Boolean = false,
) {
    val selectable: Boolean get() = valid && !installed && name.isNotBlank()
}

data class SkillPreviewUi(val source: String, val ref: String, val sha: String?, val items: List<ResolvedSkillUi>)

enum class SkillAddPhase { IDLE, RESOLVING, PREVIEW, INSTALLING, DONE }

data class SkillAddUi(
    val phase: SkillAddPhase = SkillAddPhase.IDLE,
    val error: String? = null,
    val preview: SkillPreviewUi? = null,
    val picks: Set<String> = emptySet(),
    val agentIds: Set<String> = emptySet(),
) {
    val busy: Boolean get() = phase == SkillAddPhase.RESOLVING || phase == SkillAddPhase.INSTALLING
}

/** Update check result for one skill. */
data class SkillUpdateUi(
    val checking: Boolean = false,
    val updateAvailable: Boolean = false,
    val latest: String? = null,
    val error: String? = null,
    val updating: Boolean = false,
)

// ---------------------------------------------------------------- MCP

data class McpServerRowUi(
    val id: String,
    val name: String,
    val kind: String,
    val transport: String,
    val url: String?,
    val enabled: Boolean,
    val auth: String,
    val hasToken: Boolean,
    /** A browser (OAuth) sign-in is stored for this server. */
    val signedIn: Boolean = false,
    val allowedTools: List<String> = emptyList(),
    /** Stored env placeholders (`${SECRET:…}`), preserved verbatim on upsert. */
    val envJson: String? = null,
    val command: String? = null,
    val args: List<String> = emptyList(),
) {
    val isRemote: Boolean get() = kind != "bundled"
    val host: String get() = url?.let { runCatching { URI(it).host }.getOrNull() } ?: url.orEmpty()
    val transportLabel: String get() = mcpTransportLabel(transport)
}

data class McpToolUi(val name: String, val description: String? = null, val risk: String = "write") {
    val isWrite: Boolean get() = risk != "read"
}

enum class ProbeState { CHECKING, OK, ERROR }

data class McpProbeUi(
    val state: ProbeState,
    val tools: List<McpToolUi> = emptyList(),
    val transport: String? = null,
    val error: String? = null,
)

data class McpOAuthLaunch(val serverId: String, val url: String)

enum class McpAddPhase { IDLE, TESTING, TESTED, FAILED, SAVING, DONE }

data class McpAddUi(
    val phase: McpAddPhase = McpAddPhase.IDLE,
    /** Draft fingerprint (url|transport|auth|tokenEntered) the last test ran against. */
    val testedDraft: String? = null,
    val detectedTransport: String? = null,
    val tools: List<McpToolUi> = emptyList(),
    val error: String? = null,
    val agentIds: Set<String> = emptySet(),
) {
    val busy: Boolean get() = phase == McpAddPhase.TESTING || phase == McpAddPhase.SAVING
}

/** What the add form currently holds (the token itself is never part of it). */
data class McpDraft(
    val url: String,
    val name: String,
    /** auto | streamable_http | sse */
    val transport: String = "auto",
    /** none | token | oauth */
    val auth: String = "none",
    val tokenEntered: Boolean = false,
) {
    val fingerprint: String get() = "${url.trim()}|$transport|$auth|$tokenEntered"
}

// ---------------------------------------------------------------- Screen state

data class CapabilitiesUiState(
    /** connecting | connected | disconnected */
    val connection: String = "connecting",
    val agents: List<AgentRefUi> = emptyList(),

    val skillsLoaded: Boolean = false,
    val skills: List<SkillRowUi> = emptyList(),
    /** Skill whose detail page is open. */
    val skillDetailId: String? = null,
    val skillDetail: SkillDetailUi? = null,
    val skillDetailLoading: Boolean = false,
    val skillAdd: SkillAddUi = SkillAddUi(),
    val skillUpdates: Map<String, SkillUpdateUi> = emptyMap(),
    /** Skill ids with a switch/attach/rollback/delete request in flight. */
    val skillBusy: Set<String> = emptySet(),
    val skillsNotice: String? = null,
    val skillsError: String? = null,

    val serversLoaded: Boolean = false,
    val servers: List<McpServerRowUi> = emptyList(),
    val probes: Map<String, McpProbeUi> = emptyMap(),
    /** serverId → agent ids it is attached to (from `mcp.listForAgent`). */
    val serverAgents: Map<String, Set<String>> = emptyMap(),
    val mcpAdd: McpAddUi = McpAddUi(),
    val mcpBusy: Set<String> = emptySet(),
    val mcpNotice: String? = null,
    val mcpError: String? = null,
    /** A sign-in page the screen must open once (browser sign-in). */
    val oauthLaunch: McpOAuthLaunch? = null,
    /** Directory apps (by [ConnectionApp.id]) being added right now. */
    val connecting: Set<String> = emptySet(),
    /** Settings › Connections › Mail. The password is never part of UI state. */
    val mail: MailUiState = MailUiState(),
    /** R6: Settings › Changes made by agents (`setup.changes`). */
    val agentChangesLoaded: Boolean = false,
    val agentChanges: List<AgentChangeUi> = emptyList(),
    /** Change ids with an undo in flight. */
    val changeBusy: Set<String> = emptySet(),
    val changesNotice: String? = null,
    val changesError: String? = null,
) {
    val connected: Boolean get() = connection == "connected"
    val remoteServers: List<McpServerRowUi> get() = servers.filter { it.isRemote }
    fun skill(id: String?): SkillRowUi? = skills.firstOrNull { it.id == id }
    fun server(id: String?): McpServerRowUi? = servers.firstOrNull { it.id == id }
}

/** The connected mail account as `mail.status` reports it (no password, ever). */
data class MailUiState(
    val loaded: Boolean = false,
    val connected: Boolean = false,
    val address: String = "",
    val imapHost: String = "",
    val smtpHost: String = "",
    /** A connect or disconnect request is in flight. */
    val busy: Boolean = false,
    val error: String? = null,
    val notice: String? = null,
)

/** Optional server field, `host` or `host:port`. Null when it does not parse. */
fun parseMailServer(value: String): Pair<String, Int?>? {
    val v = value.trim()
    if (v.isEmpty()) return "" to null
    val m = Regex("^([A-Za-z0-9.-]+)(?::(\\d{1,5}))?$").matchEntire(v) ?: return null
    val port = m.groupValues[2].takeIf { it.isNotEmpty() }?.toInt()
    if (port != null && port !in 1..65535) return null
    return m.groupValues[1].lowercase() to port
}

// ---------------------------------------------------------------- Reducer

object CapabilitiesReducer {

    fun reduce(state: CapabilitiesUiState, type: String, payload: JSONObject): CapabilitiesUiState = when (type) {
        "agents.list" -> state.copy(agents = parseAgents(payload))

        "skills.list" -> state.copy(skillsLoaded = true, skills = parseSkills(payload.optJSONArray("skills")))
        "setup.changes" -> state.copy(agentChangesLoaded = true, agentChanges = parseAgentChanges(payload.optJSONArray("changes")))
        "setup.changes.undone" -> {
            val id = payload.optString("id")
            if (payload.optBoolean("ok", false)) {
                val title = payload.optJSONObject("change")?.optString("title").orEmpty()
                state.copy(changeBusy = state.changeBusy - id, changesError = null, changesNotice = if (title.isBlank()) "Undone." else "Undone: $title")
            } else {
                state.copy(changeBusy = state.changeBusy - id, changesNotice = null, changesError = undoErrorMessage(payload.optString("reason")))
            }
        }
        "skills.detail" -> {
            val detail = parseSkillDetail(payload)
            when {
                detail == null -> if (state.skillDetailLoading) state.copy(skillDetail = null, skillDetailLoading = false) else state
                // Only the page the owner is looking at; a late frame for another skill is dropped.
                detail.id != state.skillDetailId -> state
                else -> state.copy(skillDetail = detail, skillDetailLoading = false, skillBusy = state.skillBusy - detail.id)
            }
        }
        "skills.resolved" -> reduceResolved(state, payload)
        "skills.installed" -> if (payload.optBoolean("ok", false)) {
            val count = payload.optJSONArray("installed")?.length() ?: 0
            val agents = state.skillAdd.agentIds.size
            state.copy(
                skillAdd = SkillAddUi(phase = SkillAddPhase.DONE),
                skillsNotice = installedNotice(count, agents),
                skillsError = null,
            )
        } else {
            state.copy(skillAdd = state.skillAdd.copy(phase = if (state.skillAdd.preview != null) SkillAddPhase.PREVIEW else SkillAddPhase.IDLE, error = skillErrorMessage(payload.optString("error"))))
        }
        "skills.enabled_changed" -> {
            val id = payload.optString("skillId")
            if (payload.optBoolean("ok", false)) state.copy(skillBusy = state.skillBusy - id)
            else state.copy(
                skillBusy = state.skillBusy - id,
                // Undo the optimistic switch.
                skills = state.skills.map { if (it.id == id) it.copy(enabled = !it.enabled) else it },
                skillDetail = state.skillDetail?.let { if (it.id == id) it.copy(enabled = !it.enabled) else it },
                skillsError = "Couldn't change the skill: ${skillErrorMessage(payload.optString("error"))}",
            )
        }
        "skills.update_check" -> {
            val id = payload.optString("skillId")
            val prior = state.skillUpdates[id] ?: SkillUpdateUi()
            val next = if (payload.optBoolean("ok", false)) {
                prior.copy(checking = false, updateAvailable = payload.optBoolean("updateAvailable", false),
                    latest = payload.optStringOrNull("latestSha")?.take(7) ?: payload.optStringOrNull("latestVersion"), error = null)
            } else prior.copy(checking = false, error = skillErrorMessage(payload.optString("error")))
            state.copy(skillUpdates = state.skillUpdates + (id to next))
        }
        "skills.deleted" -> {
            val id = payload.optString("skillId")
            if (payload.optBoolean("ok", false)) {
                val name = state.skill(id)?.name ?: state.skillDetail?.name
                state.copy(
                    skills = state.skills.filterNot { it.id == id },
                    skillDetail = if (state.skillDetail?.id == id) null else state.skillDetail,
                    skillBusy = state.skillBusy - id,
                    skillsNotice = if (name != null) "Removed $name" else "Skill removed",
                )
            } else state.copy(skillBusy = state.skillBusy - id, skillsError = "Couldn't remove the skill: ${skillErrorMessage(payload.optString("error"))}")
        }
        "skills.rolled_back" -> {
            val id = payload.optString("skillId")
            if (payload.optBoolean("ok", false)) state.copy(
                skillBusy = state.skillBusy - id,
                skillsNotice = "Restored version ${payload.optInt("restoredVersion")} as version ${payload.optInt("version")}",
            ) else state.copy(skillBusy = state.skillBusy - id, skillsError = "Couldn't roll back: ${skillErrorMessage(payload.optString("reason"))}")
        }

        "mcp.servers" -> state.copy(serversLoaded = true, servers = parseServers(payload.optJSONArray("servers")))
        "mcp.probe_result" -> {
            val id = payload.optString("serverId")
            if (id.isBlank()) state
            else state.copy(probes = state.probes + (id to if (payload.optBoolean("ok", false)) {
                McpProbeUi(ProbeState.OK, parseTools(payload.optJSONArray("tools")), payload.optStringOrNull("transport"))
            } else McpProbeUi(ProbeState.ERROR, error = mcpErrorMessage(payload.optString("error")))))
        }
        "mcp.test_result" -> {
            if (state.mcpAdd.phase != McpAddPhase.TESTING) state
            else if (payload.optBoolean("ok", false)) state.copy(mcpAdd = state.mcpAdd.copy(
                phase = McpAddPhase.TESTED,
                tools = parseTools(payload.optJSONArray("tools")),
                detectedTransport = payload.optStringOrNull("transport"),
                error = null,
            )) else state.copy(mcpAdd = state.mcpAdd.copy(phase = McpAddPhase.FAILED, tools = emptyList(), error = mcpErrorMessage(payload.optString("error"))))
        }
        "mcp.listForAgent_result" -> {
            val agentId = payload.optString("agentId")
            if (agentId.isBlank() || payload.has("error")) state
            else {
                val attached = parseServers(payload.optJSONArray("servers")).map { it.id }.toSet()
                val ids = (state.serverAgents.keys + attached)
                state.copy(serverAgents = ids.associateWith { sid ->
                    val current = state.serverAgents[sid].orEmpty()
                    if (sid in attached) current + agentId else current - agentId
                })
            }
        }
        else -> state
    }

    private fun reduceResolved(state: CapabilitiesUiState, payload: JSONObject): CapabilitiesUiState {
        if (state.skillAdd.phase != SkillAddPhase.RESOLVING) return state
        val error = payload.optStringOrNull("error")
        if (error != null) return state.copy(skillAdd = state.skillAdd.copy(phase = SkillAddPhase.IDLE, error = skillErrorMessage(error), preview = null))
        val preview = parsePreview(payload)
        if (preview.items.isEmpty()) return state.copy(skillAdd = state.skillAdd.copy(phase = SkillAddPhase.IDLE, error = "No skills found there.", preview = null))
        val selectable = preview.items.filter { it.selectable }.map { it.name }
        // A single installable skill is picked for the owner; several wait for a choice.
        return state.copy(skillAdd = state.skillAdd.copy(
            phase = SkillAddPhase.PREVIEW,
            preview = preview,
            error = null,
            picks = if (selectable.size == 1) selectable.toSet() else emptySet(),
        ))
    }

    fun installedNotice(skills: Int, agents: Int): String {
        val s = if (skills == 1) "1 skill" else "$skills skills"
        return if (agents == 0) "Installed $s" else "Installed $s for ${if (agents == 1) "1 agent" else "$agents agents"}"
    }

    // ------------------------------------------------------------ parsing

    fun parseAgents(payload: JSONObject): List<AgentRefUi> {
        val arr = payload.optJSONArray("agents") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val id = o.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            AgentRefUi(id, o.optString("name").ifBlank { id })
        }
    }

    fun parseSkills(arr: JSONArray?): List<SkillRowUi> = (0 until (arr?.length() ?: 0)).mapNotNull { i ->
        val o = arr?.optJSONObject(i) ?: return@mapNotNull null
        val id = o.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
        SkillRowUi(
            id = id,
            name = o.optString("name"),
            description = o.optString("description"),
            source = o.optString("source"),
            sourceRef = o.optStringOrNull("sourceRef"),
            enabled = o.optBoolean("enabled", false),
            version = o.optInt("version", 0),
            agentCount = o.optInt("agentCount", 0),
            requiredTools = o.optJSONArray("requiredTools").strings(),
            madeBy = madeBy(o),
        )
    }.sortedBy { it.name.lowercase() }

    fun parseSkillDetail(payload: JSONObject): SkillDetailUi? {
        val o = payload.optJSONObject("skill") ?: return null
        val versions = payload.optJSONArray("versions")
        return SkillDetailUi(
            id = o.optString("id"),
            name = o.optString("name"),
            description = o.optString("description"),
            source = o.optString("source"),
            sourceRef = o.optStringOrNull("sourceRef"),
            enabled = o.optBoolean("enabled", false),
            version = o.optInt("version", 0),
            content = o.optString("content"),
            versions = (0 until (versions?.length() ?: 0)).mapNotNull { i ->
                versions?.optJSONObject(i)?.let { SkillVersionUi(it.optInt("version"), it.optLong("createdAt"), it.optStringOrNull("sha")) }
            },
            agentIds = payload.optJSONArray("agentIds").strings().toSet(),
            madeBy = madeBy(o),
        )
    }

    /** "Research Scout" for a skill an agent wrote; "an agent" when the agent is gone. */
    private fun madeBy(o: JSONObject): String? {
        val by = o.optJSONObject("madeBy") ?: return if (o.optString("source").startsWith("agent:")) "an agent" else null
        return by.optStringOrNull("agentName") ?: "an agent"
    }

    fun parsePreview(payload: JSONObject): SkillPreviewUi {
        val arr = payload.optJSONArray("items")
        return SkillPreviewUi(
            source = payload.optString("source"),
            ref = payload.optString("ref"),
            sha = payload.optStringOrNull("sha"),
            items = (0 until (arr?.length() ?: 0)).mapNotNull { i ->
                val o = arr?.optJSONObject(i) ?: return@mapNotNull null
                ResolvedSkillUi(
                    name = o.optString("name"),
                    description = o.optString("description"),
                    version = o.optStringOrNull("version"),
                    requiredTools = o.optJSONArray("requiredTools").strings(),
                    hasScripts = o.optBoolean("hasScripts", false),
                    valid = o.optBoolean("valid", false),
                    error = o.optStringOrNull("error"),
                    installed = o.optBoolean("installed", false),
                )
            },
        )
    }

    fun parseServers(arr: JSONArray?): List<McpServerRowUi> = (0 until (arr?.length() ?: 0)).mapNotNull { i ->
        val o = arr?.optJSONObject(i) ?: return@mapNotNull null
        val id = o.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val cfg = o.optStringOrNull("configJson")?.let { runCatching { JSONObject(it) }.getOrNull() }
        McpServerRowUi(
            id = id,
            name = o.optString("name"),
            kind = o.optString("kind", "remote"),
            transport = o.optString("transport", "streamable_http"),
            url = o.optStringOrNull("url"),
            enabled = o.optBoolean("enabled", false),
            auth = o.optString("auth", "none"),
            hasToken = o.optBoolean("hasToken", false),
            signedIn = o.optBoolean("signedIn", false),
            allowedTools = o.optJSONArray("allowedTools").strings(),
            envJson = cfg?.optJSONObject("env")?.takeIf { it.length() > 0 }?.toString(),
            command = cfg?.optStringOrNull("command"),
            args = cfg?.optJSONArray("args").strings(),
        )
    }.sortedBy { it.name.lowercase() }

    fun parseTools(arr: JSONArray?): List<McpToolUi> = (0 until (arr?.length() ?: 0)).mapNotNull { i ->
        val o = arr?.optJSONObject(i) ?: return@mapNotNull null
        val name = o.optString("name").takeIf { it.isNotBlank() } ?: return@mapNotNull null
        // Fail closed: anything that isn't explicitly read is a write tool.
        McpToolUi(name, o.optStringOrNull("description"), if (o.optString("risk") == "read") "read" else "write")
    }
}

// ---------------------------------------------------------------- Rules shared by VM and UI

/** Client-side check before any network call. Returns an error message or null. */
fun validateSkillLink(input: String): String? {
    val t = input.trim()
    if (t.isEmpty()) return "Paste a link first."
    if (t.lowercase().startsWith("http://")) return "Only HTTPS links work. Plain HTTP is blocked."
    return when (parseSkillLink(t)) {
        SkillLink.Invalid, is SkillLink.PastedContent -> "That isn't a skill link. Use owner/repo, a GitHub repo or folder, skills.sh, ClawHub or a raw SKILL.md link."
        else -> null
    }
}

fun validatePastedSkill(text: String): String? {
    val t = text.trim()
    if (t.isEmpty()) return "Paste the SKILL.md text first."
    if (!(t.startsWith("---\n") || t.startsWith("---\r\n") || Regex("^# \\S").containsMatchIn(t))) {
        return "A SKILL.md starts with --- frontmatter that has a name and a description."
    }
    if (t.toByteArray().size > 256 * 1024) return "That SKILL.md is over 256 KB."
    return null
}

/** Result of reading the server link the owner typed. */
sealed class McpLinkCheck {
    data class Remote(val url: String, val suggestedName: String, val transport: String, val auth: String) : McpLinkCheck()
    data class Error(val message: String) : McpLinkCheck()
}

fun checkMcpLink(input: String): McpLinkCheck {
    val t = input.trim()
    if (t.isEmpty()) return McpLinkCheck.Error("Paste a server address first.")
    if (t.lowercase().startsWith("http://")) return McpLinkCheck.Error("Only HTTPS addresses work. Plain HTTP is blocked.")
    return when (val link = parseMcpLink(t)) {
        is McpLink.HttpsUrl -> McpLinkCheck.Remote(link.url, suggestedServerName(link.url), if (link.transport == "SSE") "sse" else "auto", "none")
        is McpLink.Smithery -> {
            val url = "https://server.smithery.ai/${link.serverId}/mcp"
            McpLinkCheck.Remote(url, link.serverId.substringAfterLast('/').removePrefix("@").removeSuffix("-mcp"), "streamable_http", "token")
        }
        is McpLink.GithubRepo -> McpLinkCheck.Error("Servers from a GitHub repo run with npx or uvx on a paired server, which isn't available yet. Paste the server's HTTPS address instead.")
        is McpLink.McpRegistry -> McpLinkCheck.Error("MCP Registry lookup isn't available yet. Paste the server's HTTPS address instead.")
        McpLink.Invalid -> McpLinkCheck.Error("That isn't a server address. Use an HTTPS link such as https://example.com/mcp.")
    }
}

/** `mcp.deepwiki.com` → `deepwiki`; `api.example.co/mcp` → `example`. */
fun suggestedServerName(url: String): String {
    val host = runCatching { URI(url).host }.getOrNull().orEmpty().removePrefix("www.")
    val parts = host.split('.').filter { it.isNotBlank() }
    return when {
        parts.size > 2 -> parts[parts.size - 2]
        parts.isNotEmpty() -> parts[0]
        else -> "server"
    }
}

/** Server-name rule shared by add and rename: required, ≤80, unique (case-insensitive). */
fun validateServerName(name: String, existing: List<McpServerRowUi>, selfId: String? = null): String? {
    val n = name.trim()
    if (n.isEmpty()) return "Give the server a name."
    if (n.length > 80) return "Keep the name under 80 characters."
    if (existing.any { it.id != selfId && it.name.equals(n, ignoreCase = true) }) return "That name is in use. Pick another."
    return null
}

/**
 * New allowlist after turning [tool] on/off. Runtime treats an empty list as
 * "every discovered tool", so turning one off from the default expands to the
 * explicit rest. Returns null when the change would leave no tool allowed
 * (empty would silently mean "all"); the UI keeps that switch locked.
 */
fun nextAllowedTools(current: List<String>, discovered: List<String>, tool: String, allow: Boolean): List<String>? {
    val effective = if (current.isEmpty()) discovered else current.filter { it in discovered || discovered.isEmpty() }
    val next = if (allow) (effective + tool).distinct() else effective - tool
    if (next.isEmpty()) return null
    return if (discovered.isNotEmpty() && next.toSet() == discovered.toSet()) emptyList() else next
}

fun isToolAllowed(allowed: List<String>, tool: String): Boolean = allowed.isEmpty() || tool in allowed

fun skillSourceLabel(source: String, madeBy: String? = null): String = when {
    madeBy != null || source.startsWith("agent:") -> "Made by ${madeBy ?: "an agent"}"
    source == "paste" -> "Pasted"
    source == "builtin" || source == "bundled" -> "Built in"
    source.contains("skills.sh") -> "skills.sh"
    source.contains("clawhub") -> "ClawHub"
    source.contains("raw.githubusercontent") -> "Raw link"
    else -> "GitHub"
}

fun mcpTransportLabel(transport: String): String = when (transport) {
    "streamable_http" -> "HTTP"
    "sse" -> "SSE"
    "bundled_js" -> "Built in"
    "auto" -> "Automatic"
    else -> transport
}

/** Strip `CODE: detail` into a sentence the owner can act on. */
fun skillErrorMessage(raw: String?): String {
    val text = raw.orEmpty()
    val code = text.substringBefore(':').trim()
    val detail = text.substringAfter(':', "").trim()
    return when (code) {
        "SKILL_NOT_SKILL_LINK", "SKILL_URL_INVALID" -> "That isn't a skill link. Use owner/repo, a GitHub repo or folder, skills.sh, ClawHub or a raw SKILL.md link."
        "SKILL_HTTPS_REQUIRED" -> "Only HTTPS links work. Plain HTTP is blocked."
        "SKILL_NOT_SKILL_CONTENT" -> "That doesn't look like a SKILL.md. It needs --- frontmatter with a name and a description."
        "SKILL_FRONTMATTER_MISSING", "SKILL_FRONTMATTER_INCOMPLETE" -> "The SKILL.md frontmatter needs a name and a description."
        "SKILL_REPO_EMPTY" -> "No SKILL.md files were found there."
        "SKILL_REPO_TOO_LARGE" -> "That repo has more than 50 skills. Link to a folder instead."
        "SKILL_TOO_LARGE" -> "A SKILL.md there is over 256 KB."
        "SKILL_REF_NOT_FOUND" -> "That branch, tag or repo wasn't found."
        "SKILL_FETCH_TIMEOUT" -> "The source took too long to answer. Try again."
        "SKILL_FETCH_FAILED" -> "Couldn't reach the source. Check the connection and try again."
        "SKILL_FETCH_HTTP" -> when {
            detail.contains("HTTP 404") -> "Not found. Check the owner, repo and path."
            detail.contains("HTTP 403") || detail.contains("HTTP 429") -> "GitHub refused the request. Its hourly limit may be used up; try again later."
            else -> "The source answered with an error${if (detail.isNotBlank()) " ($detail)" else ""}."
        }
        "SKILL_RESOLVE_EXPIRED" -> "The preview expired. Find the skill again."
        "SKILL_INVALID", "SKILL_NAME_NOT_IN_SOURCE" -> "That skill isn't valid any more. Find it again."
        "SKILL_INSTALL_EMPTY" -> "Pick at least one skill."
        "SKILL_NOT_FOUND" -> "That skill no longer exists."
        "SKILL_VERSION_NOT_FOUND" -> "That version no longer exists."
        "SKILL_RESOLVER_UNAVAILABLE", "SKILL_INSTALLER_UNAVAILABLE" -> "Installing skills isn't available in this version."
        "" -> "Something went wrong."
        else -> text
    }
}

fun mcpErrorMessage(raw: String?): String = when (raw.orEmpty()) {
    "MCP_HTTPS_ONLY" -> "Only HTTPS addresses work. Plain HTTP is blocked."
    "MCP_URL_INVALID" -> "That address isn't valid."
    "MCP_NAME_INVALID" -> "Give the server a name under 80 characters."
    "MCP_TOKEN_REQUIRED" -> "Token required. The server answered 401."
    "MCP_TOKEN_REJECTED" -> "The server rejected the token (401)."
    "MCP_SIGN_IN_REQUIRED" -> "Sign in needed."
    "MCP_OAUTH_DENIED" -> "Sign-in was cancelled."
    "MCP_OAUTH_STATE_MISMATCH" -> "That sign-in expired. Start it again."
    "MCP_OAUTH_CALLBACK_INVALID", "MCP_OAUTH_AUTHORIZATION_FAILED" -> "The service did not finish the sign-in. Start it again."
    "MCP_OAUTH_EXCHANGE_FAILED", "MCP_OAUTH_INVALID_GRANT" -> "The service refused the sign-in. Start it again."
    "MCP_OAUTH_NOT_SAVED" -> "Couldn't store the sign-in securely. Try again."
    "MCP_OAUTH_REGISTRATION_UNSUPPORTED", "MCP_OAUTH_REGISTRATION_FAILED" -> "This server doesn't let new apps sign in by browser. Use a token instead."
    "MCP_OAUTH_METADATA_NOT_FOUND", "MCP_OAUTH_METADATA_INVALID" -> "This server doesn't offer browser sign-in. Use a token instead."
    "MCP_OAUTH_PKCE_UNSUPPORTED", "MCP_OAUTH_ISSUER_MISMATCH", "MCP_OAUTH_RESOURCE_MISMATCH", "MCP_OAUTH_HTTPS_ONLY" -> "This server's sign-in setup isn't safe to use."
    "MCP_OAUTH_NETWORK" -> "Couldn't reach the sign-in service. Check your connection."
    "MCP_OAUTH_RUNTIME_UNREACHABLE" -> "Your agents didn't answer. Sign in again in a moment."
    "MCP_OAUTH_FAILED" -> "Sign-in failed."
    "MCP_TIMEOUT" -> "The server took too long to answer."
    "MCP_CONNECT_FAILED" -> "Couldn't connect. Check the address and your connection."
    "MCP_HTTP_ERROR" -> "The server answered with an HTTP error."
    "MCP_MALFORMED_RESPONSE", "MCP_PROTOCOL_ERROR" -> "That address answered, but not as an MCP server."
    "MCP_STREAM_CLOSED" -> "The server closed the connection."
    "MCP_SERVER_NOT_FOUND" -> "That server no longer exists."
    "MCP_BUNDLED_NOT_REGISTERED" -> "This built-in server isn't running."
    "" -> "Something went wrong."
    else -> raw.orEmpty()
}

internal fun JSONObject.optStringOrNull(key: String): String? =
    if (isNull(key)) null else optString(key).takeIf { it.isNotBlank() && it != "null" }

internal fun JSONArray?.strings(): List<String> =
    if (this == null) emptyList() else (0 until length()).mapNotNull { optString(it).takeIf { s -> s.isNotBlank() } }

// ---------------------------------------------------------------- R6 changes made by agents

/** One self-setup change an agent made after the owner approved it. */
data class AgentChangeUi(
    val id: String,
    val agentName: String,
    val kind: String,
    val title: String,
    val createdAt: Long,
    val undoneAt: Long? = null,
    val undoNote: String? = null,
    /** Skill, server or job the change made. */
    val targetId: String? = null,
    /** An added MCP server waits for the owner's browser sign-in (R3 flow). */
    val signInNeeded: Boolean = false,
)

fun parseAgentChanges(arr: JSONArray?): List<AgentChangeUi> = (0 until (arr?.length() ?: 0)).mapNotNull { i ->
    val o = arr?.optJSONObject(i) ?: return@mapNotNull null
    val id = o.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
    AgentChangeUi(
        id = id,
        agentName = o.optString("agentName").takeIf { it.isNotBlank() && it != "null" } ?: "A deleted agent",
        kind = o.optString("kind"),
        title = o.optString("title"),
        createdAt = o.optLong("createdAt", 0L),
        undoneAt = if (o.isNull("undoneAt")) null else o.optLong("undoneAt"),
        undoNote = o.optString("undoNote").takeIf { it.isNotBlank() && it != "null" },
        targetId = o.optString("targetId").takeIf { it.isNotBlank() && it != "null" },
        signInNeeded = o.optJSONObject("detail")?.optBoolean("signInNeeded", false) == true,
    )
}

fun undoErrorMessage(reason: String): String = when {
    reason == "ALREADY_UNDONE" -> "This change was already undone."
    reason == "CHANGE_NOT_FOUND" -> "This change is no longer recorded."
    reason == "UNDO_UNAVAILABLE" -> "This change can't be undone here."
    reason.contains("NOT_FOUND") -> "What this change made is already gone."
    reason.isBlank() -> "Couldn't undo the change."
    else -> "Couldn't undo the change ($reason)."
}
