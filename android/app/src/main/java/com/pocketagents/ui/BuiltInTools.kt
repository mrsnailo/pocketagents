package com.pocketagents.ui

import androidx.compose.foundation.layout.*
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import org.json.JSONObject

/** An MCP server row from `mcp.list` / `mcp.listForAgent`. */
data class McpServerInfo(
    val id: String,
    val name: String,
    val enabled: Boolean,
    val allowedTools: List<String> = emptyList(),
    val agentTools: List<String> = emptyList(),
)

/** A built-in tool backed by a bundled MCP server, matched by server name. */
data class BuiltInToolSpec(
    val serverName: String,
    val label: String,
    val description: String,
    val iconRes: Int,
    /** Every tool of the bundled server; attaching grants all of them (design §4.1). */
    val tools: List<String>,
)

data class BuiltInToolRow(
    val spec: BuiltInToolSpec,
    val serverId: String?,
    val attached: Boolean,
    val globallyEnabled: Boolean,
) {
    /** The switch works only when the server exists and is on in Settings (or to turn it off). */
    val switchEnabled: Boolean get() = serverId != null && (globallyEnabled || attached)
    val supporting: String get() = when {
        serverId == null -> "Not available on this phone"
        !globallyEnabled -> "OFF IN SETTINGS"
        else -> spec.description
    }
}

object BuiltInTools {
    val SPECS = listOf(
        BuiltInToolSpec("web-search", "Web search", "Searches the web for current information", R.drawable.ms_travel_explore, listOf("web_search")),
        BuiltInToolSpec(
            "browser", "Browser", "Reads and acts on pages; asks before each task", R.drawable.ms_language,
            listOf(
                "browser_open", "browser_snapshot", "browser_find", "browser_act", "browser_navigate",
                "browser_wait", "browser_screenshot", "browser_request_takeover", "browser_close", "browser_tab",
            ),
        ),
        BuiltInToolSpec(
            "git", "Git", "Edits, commits and branches in the project; asks before push, merge and PRs", R.drawable.ms_code,
            listOf(
                "git_status", "git_log", "git_diff", "git_show", "git_branch_list", "git_read_file", "git_list_files",
                "git_write_file", "git_add", "git_commit", "git_branch_create", "git_checkout",
                "git_fetch", "git_pull", "git_push", "git_merge_session",
                "github_pr_create", "github_pr_list", "github_pr_status",
                "git_remote_list", "git_remote_set", "github_repo_list",
            ),
        ),
        BuiltInToolSpec(
            "memory", "Memory", "Saves and searches notes in this project", R.drawable.ms_neurology,
            listOf("memory_save", "memory_search"),
        ),
        // Connected in Settings › Connections; the tools say so when they are not.
        BuiltInToolSpec(
            "calendar", "Calendar", "Reads phone calendar events; asks before changes", R.drawable.ms_calendar_month,
            listOf("calendar_events", "calendar_create_event", "calendar_update_event", "calendar_delete_event"),
        ),
        BuiltInToolSpec(
            "mail", "Mail", "Searches and reads mail; asks before sending", R.drawable.ms_mail,
            listOf("mail_search", "mail_read", "mail_send"),
        ),
        // R6: off until the owner switches it on for an agent; every change asks, every time.
        BuiltInToolSpec(
            "setup", "Self-setup", "Proposes skills, servers, tools and jobs for itself; asks you every time", R.drawable.ms_build,
            listOf("skill_create", "skill_update", "mcp_add", "agent_request_tools", "job_create", "job_list", "job_stop"),
        ),
    )

    fun parseServers(payload: JSONObject): List<McpServerInfo> {
        val arr = payload.optJSONArray("servers") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { index ->
            val o = arr.optJSONObject(index) ?: return@mapNotNull null
            val id = o.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            fun strings(key: String): List<String> {
                val a = o.optJSONArray(key) ?: return emptyList()
                return (0 until a.length()).mapNotNull { a.optString(it).takeIf { s -> s.isNotBlank() } }
            }
            McpServerInfo(
                id = id,
                name = o.optString("name"),
                enabled = o.optBoolean("enabled", true),
                allowedTools = strings("allowedTools"),
                agentTools = strings("agentTools"),
            )
        }
    }

    fun rows(servers: List<McpServerInfo>, attachedServerIds: Set<String>): List<BuiltInToolRow> = SPECS.map { spec ->
        val server = servers.firstOrNull { it.name == spec.serverName }
        BuiltInToolRow(
            spec = spec,
            serverId = server?.id,
            attached = server != null && server.id in attachedServerIds,
            globallyEnabled = server?.enabled ?: false,
        )
    }

    /** Capabilities row subtitle, e.g. "Browser, Web search". */
    fun summary(rows: List<BuiltInToolRow>): String =
        rows.filter { it.attached }.map { it.spec.label }.sorted().joinToString(", ").ifBlank { "None yet" }

    /** Formats a summary of attached non-bundled MCP servers for the agent settings screen. */
    fun mcpServersSummary(servers: List<McpServerInfo>, attachedServerIds: Set<String>): String {
        val bundledNames = SPECS.map { it.serverName }.toSet()
        val customServers = servers.filter { it.name !in bundledNames && it.id in attachedServerIds }
        if (customServers.isEmpty()) return "None yet"
        return customServers.joinToString(", ") { s ->
            val toolCount = if (s.agentTools.isNotEmpty()) s.agentTools.size else s.allowedTools.size
            if (toolCount > 0) "${s.name} · ${pluralTools(toolCount)}" else s.name
        }
    }

    private fun pluralTools(n: Int): String = if (n == 1) "1 tool" else "$n tools"

    /** Full grant for an attach: the known tools plus any extra tools the server exposes. */
    fun toolsToGrant(serverId: String, servers: List<McpServerInfo>): List<String> {
        val server = servers.firstOrNull { it.id == serverId } ?: return emptyList()
        val spec = SPECS.firstOrNull { it.serverName == server.name }
        return ((spec?.tools ?: emptyList()) + server.allowedTools).distinct()
    }
}

/** Agent settings › Capabilities › Built-in tools (design §4.1, prototype aTools). */
@Composable
fun BuiltInToolsPage(
    agentName: String,
    rows: List<BuiltInToolRow>,
    onToggle: (serverId: String, attach: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp)) {
        PaListGroup {
            rows.forEachIndexed { index, row ->
                PaListItem(
                    headline = row.spec.label,
                    supporting = row.supporting,
                    index = index,
                    count = rows.size,
                    enabled = row.switchEnabled,
                    onClick = row.serverId?.takeIf { row.switchEnabled }?.let { id -> { onToggle(id, !row.attached) } },
                    leading = {
                        Icon(painterResource(row.spec.iconRes), contentDescription = null,
                            modifier = Modifier.size(PaIconSize.Standard), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    },
                    trailing = {
                        Switch(
                            checked = row.attached,
                            enabled = row.switchEnabled,
                            onCheckedChange = { checked -> row.serverId?.let { onToggle(it, checked) } },
                            modifier = Modifier.semantics { contentDescription = "Give ${row.spec.label} to $agentName" },
                        )
                    },
                )
            }
        }
        Text(
            "Built-in tools run inside the app. Tools that change things still ask before they run. Calendar and mail are connected in Settings › Connections.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 4.dp, vertical = 12.dp),
        )
    }
}
