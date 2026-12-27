package com.pocketagents.ui.settings.capabilities

import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.components.EmptyState
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonGroup
import com.pocketagents.ui.components.PaButtonGroupOption
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.components.WavyProgress

/** Word + colour for a server's live state; the word is always shown (a11y floor). */
internal data class ServerStatus(val word: String, val color: Color)

@Composable
internal fun serverStatus(row: McpServerRowUi, probe: McpProbeUi?): ServerStatus = when {
    !row.enabled -> ServerStatus("Off", MaterialTheme.colorScheme.outline)
    probe == null || probe.state == ProbeState.CHECKING -> ServerStatus("Checking", MaterialTheme.colorScheme.outline)
    probe.state == ProbeState.OK -> ServerStatus("Connected", MaterialTheme.colorScheme.primary)
    probe.error?.startsWith("Sign in") == true -> ServerStatus("Needs sign-in", MaterialTheme.colorScheme.error)
    else -> ServerStatus(if (probe.error?.startsWith("Token") == true || probe.error?.contains("401") == true) "Needs token" else "Connection failed", MaterialTheme.colorScheme.error)
}

@Composable
private fun Led(color: Color) {
    Canvas(Modifier.size(10.dp)) { drawCircle(color) }
}

/**
 * Browser sign-in plumbing for every MCP page: opens the sign-in page the runtime asked
 * for, and shows the outcome once the redirect came back.
 */
@Composable
fun McpOAuthEffects(vm: CapabilitiesViewModel) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val state by vm.state.collectAsStateWithLifecycle()
    val result by McpOAuthRelay.result.collectAsStateWithLifecycle()
    androidx.compose.runtime.LaunchedEffect(state.oauthLaunch) {
        state.oauthLaunch?.let { vm.oauthLaunched(openMcpSignIn(context, it.url)) }
    }
    androidx.compose.runtime.LaunchedEffect(result) {
        result?.let { vm.onOAuthResult(it); McpOAuthRelay.consume() }
    }
}

// ================================================================ MCP tab

@Composable
fun McpTabContent(
    state: CapabilitiesUiState,
    onAdd: () -> Unit,
    onOpen: (String) -> Unit,
    onToggle: (String, Boolean) -> Unit,
    onRefresh: () -> Unit,
    onRetry: () -> Unit,
    onDismissMessage: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val servers = state.remoteServers
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        CapConnectionStrip(state.connection, onRetry, "MCP servers")
        CapMessage(state.mcpNotice, state.mcpError, onDismissMessage)
        when {
            !state.serversLoaded && state.connected -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(8.dp)) {
                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                Text("Loading servers…", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            state.serversLoaded && servers.isEmpty() -> EmptyState(
                title = "No MCP servers yet",
                body = "An MCP server gives agents extra tools. Add one by its HTTPS address.",
                action = { PaButton("Add server", onAdd, enabled = state.connected, leadingIcon = { AddIconMcp() }) },
            )
            servers.isNotEmpty() -> {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(plural(servers.size, "server"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, modifier = Modifier.weight(1f))
                    androidx.compose.material3.IconButton(onClick = onRefresh, enabled = state.connected) {
                        Icon(painterResource(R.drawable.ms_refresh), contentDescription = "Check all servers")
                    }
                    PaButton("Add server", onAdd, kind = PaButtonKind.TONAL, enabled = state.connected, leadingIcon = { AddIconMcp() })
                }
                PaListGroup {
                    servers.forEachIndexed { index, row ->
                        val probe = state.probes[row.id]
                        val status = serverStatus(row, probe)
                        val agents = state.serverAgents[row.id]?.size
                        val meta = buildList {
                            add(status.word)
                            add(row.transportLabel)
                            if (probe?.state == ProbeState.OK) {
                                val allowed = probe.tools.count { isToolAllowed(row.allowedTools, it.name) }
                                add(plural(allowed, "tool"))
                            }
                            if (agents != null) add(plural(agents, "agent"))
                        }.joinToString(" · ")
                        PaListItem(
                            headline = row.name,
                            supporting = row.host,
                            meta = meta,
                            index = index,
                            count = servers.size,
                            onClick = { onOpen(row.id) },
                            leading = { Led(status.color) },
                            trailing = {
                                Switch(
                                    checked = row.enabled,
                                    onCheckedChange = { onToggle(row.id, it) },
                                    enabled = state.connected && row.id !in state.mcpBusy,
                                    modifier = Modifier.semantics { contentDescription = "${row.name} on" },
                                )
                            },
                        )
                    }
                }
            }
        }
        if (state.serversLoaded) {
            CapNote("The phone connects to HTTPS servers. Built-in tools such as web search and git are under Connections & abilities › Built-in tools.")
        }
    }
}

@Composable
private fun AddIconMcp() {
    Icon(painterResource(R.drawable.ms_add), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
    Spacer(Modifier.width(8.dp))
}

// ================================================================ Add server

@Composable
fun McpAddPage(
    state: CapabilitiesUiState,
    onTest: (McpDraft, String) -> Unit,
    onSave: (McpDraft, String, Boolean) -> Unit,
    onToggleAgent: (String) -> Unit,
    onRetry: () -> Unit,
    /** Opened from a Connections row for Zapier or Composio: shows whose servers the data crosses. */
    aggregator: ConnectionAggregator? = null,
) {
    val add = state.mcpAdd
    var url by rememberSaveable { mutableStateOf("") }
    var name by rememberSaveable { mutableStateOf("") }
    var nameEdited by rememberSaveable { mutableStateOf(false) }
    var transport by rememberSaveable { mutableStateOf("auto") }
    var auth by rememberSaveable { mutableStateOf("none") }
    // The token is held only in memory for this page; never saved state, never echoed back.
    var token by remember { mutableStateOf("") }
    var linkError by rememberSaveable { mutableStateOf<String?>(null) }
    var detected by rememberSaveable { mutableStateOf(false) }

    fun detect() {
        when (val r = checkMcpLink(url)) {
            is McpLinkCheck.Error -> { linkError = r.message; detected = false }
            is McpLinkCheck.Remote -> {
                linkError = null
                detected = true
                url = r.url
                if (!nameEdited) name = r.suggestedName
                transport = r.transport
                auth = r.auth
            }
        }
    }

    val draft = McpDraft(url = url, name = name, transport = transport, auth = auth, tokenEntered = token.isNotBlank())
    val busy = add.busy
    val testedThis = add.phase == McpAddPhase.TESTED && add.testedDraft == draft.fingerprint
    val failedThis = add.phase == McpAddPhase.FAILED && add.testedDraft == draft.fingerprint

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        CapConnectionStrip(state.connection, onRetry, "MCP servers")
        Text("Server address", style = MaterialTheme.typography.titleSmall)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = url,
                onValueChange = { url = it; detected = false; linkError = null },
                modifier = Modifier.weight(1f),
                singleLine = true,
                enabled = !busy,
                placeholder = { Text(aggregator?.placeholder ?: "https://example.com/mcp") },
                isError = linkError != null,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done, autoCorrectEnabled = false, capitalization = KeyboardCapitalization.None),
                keyboardActions = KeyboardActions(onDone = { detect() }),
            )
            PaButton("Find", { detect() }, kind = if (detected) PaButtonKind.TONAL else PaButtonKind.FILLED, enabled = !busy, height = 48.dp)
        }
        if (linkError != null) CapFieldError(linkError!!)
        else CapNote(if (aggregator != null) "Copy the MCP link from your ${aggregator.name} account and paste it here." else "An HTTPS address (Streamable HTTP or SSE) or a smithery.ai/server page.")
        (aggregatorFor(url) ?: aggregator)?.let { AggregatorPrivacyCard(it) }

        if (!detected && aggregator != null) return@Column
        if (!detected) {
            CapSection("Try one")
            PaListGroup {
                PaListItem(
                    headline = "DeepWiki",
                    supporting = "https://mcp.deepwiki.com/mcp · public, no sign-in",
                    index = 0,
                    count = 1,
                    enabled = !busy,
                    onClick = { url = "https://mcp.deepwiki.com/mcp"; detect() },
                    leading = { Icon(painterResource(R.drawable.ms_language), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                )
            }
            return@Column
        }

        Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHigh, modifier = Modifier.fillMaxWidth()) {
            Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(painterResource(R.drawable.ms_smartphone), contentDescription = null, tint = MaterialTheme.colorScheme.primary)
                Column {
                    Text("Runs from this phone", style = MaterialTheme.typography.titleSmall)
                    Text("Agents reach it over HTTPS while they work.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }

        val nameError = if (name.isNotEmpty() || nameEdited) validateServerName(name, state.servers) else null
        OutlinedTextField(
            value = name,
            onValueChange = { name = it; nameEdited = true },
            label = { Text("Name") },
            singleLine = true,
            enabled = !busy,
            isError = nameError != null,
            modifier = Modifier.fillMaxWidth(),
        )
        if (nameError != null) CapFieldError(nameError)

        CapSection("Transport")
        PaButtonGroup(
            options = listOf(PaButtonGroupOption("auto", "Automatic"), PaButtonGroupOption("streamable_http", "HTTP"), PaButtonGroupOption("sse", "SSE")),
            selectedId = transport,
            onSelect = { if (!busy) transport = it },
        )
        CapSection("Sign-in")
        PaButtonGroup(
            options = listOf(PaButtonGroupOption("none", "None"), PaButtonGroupOption("oauth", "Browser"), PaButtonGroupOption("token", "Token")),
            selectedId = auth,
            onSelect = { if (!busy) auth = it },
        )
        if (auth == "token") {
            OutlinedTextField(
                value = token,
                onValueChange = { token = it },
                label = { Text("Token") },
                placeholder = { Text("Paste a token") },
                singleLine = true,
                enabled = !busy,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                modifier = Modifier.fillMaxWidth(),
            )
            CapNote("Sent as a Bearer token. Stored encrypted on this phone and never shown again.")
        }
        if (auth == "oauth") {
            CapNote("Saving opens the service's sign-in page in your browser. PocketAgents never sees your password; the sign-in it gets back is stored encrypted on this phone.")
        }

        if (add.phase == McpAddPhase.TESTING) {
            WavyProgress(Modifier.fillMaxWidth())
        }
        if (auth != "oauth") PaButton(
            when {
                add.phase == McpAddPhase.TESTING -> "Connecting…"
                testedThis -> "Test again"
                else -> "Test connection"
            },
            { onTest(draft, token) },
            kind = if (testedThis) PaButtonKind.TONAL else PaButtonKind.FILLED,
            enabled = !busy && state.connected,
            leadingIcon = { Icon(painterResource(R.drawable.ms_network_check), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)); Spacer(Modifier.width(8.dp)) },
        )

        if (testedThis) {
            CapCheckLine(CheckKind.OK, "Connected${add.detectedTransport?.let { " over ${mcpTransportLabel(it)}" } ?: ""} · ${plural(add.tools.size, "tool")} found")
            if (add.tools.isNotEmpty()) {
                CapSection("Tools")
                ToolList(add.tools)
            }
            CapSection("Give it to")
            AgentChips(state.agents, add.agentIds, onToggleAgent, enabled = !busy)
            CapNote("Agents get the read tools. Tools that change things always ask you first.")
        } else if (add.phase == McpAddPhase.FAILED || add.error != null) {
            add.error?.let { CapFieldError(it) }
        }

        if (add.phase == McpAddPhase.SAVING) WavyProgress(Modifier.fillMaxWidth())
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End), modifier = Modifier.fillMaxWidth()) {
            if (failedThis && add.error != null && !add.error.startsWith("Only HTTPS")) {
                TextButton(onClick = { onSave(draft, token, true) }, enabled = !busy && nameError == null && state.connected) { Text("Save anyway") }
            }
            PaButton(
                when {
                    add.phase == McpAddPhase.SAVING -> "Saving…"
                    auth == "oauth" -> "Save and sign in"
                    else -> "Save server"
                },
                { onSave(draft, token, false) },
                enabled = (testedThis || auth == "oauth") && !busy && nameError == null && name.isNotBlank() && state.connected,
            )
        }
    }
}

@Composable
private fun ToolList(tools: List<McpToolUi>, allowed: List<String>? = null, enabled: Boolean = false, onToggle: ((String, Boolean) -> Unit)? = null) {
    PaListGroup {
        tools.forEachIndexed { i, tool ->
            val on = allowed?.let { isToolAllowed(it, tool.name) }
            val lastOn = on == true && allowed != null && tools.count { isToolAllowed(allowed, it.name) } == 1
            PaListItem(
                headline = tool.name,
                supporting = tool.description?.lineSequence()?.firstOrNull()?.take(160),
                meta = if (tool.isWrite) "Changes things · always asks" else "Read only",
                index = i,
                count = tools.size,
                leading = {
                    Icon(
                        painterResource(if (tool.isWrite) R.drawable.ms_edit else R.drawable.ms_search),
                        contentDescription = if (tool.isWrite) "Write tool" else "Read tool",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
                trailing = if (on != null && onToggle != null) { {
                    Switch(
                        checked = on,
                        onCheckedChange = { onToggle(tool.name, it) },
                        enabled = enabled && !lastOn,
                        modifier = Modifier.semantics { contentDescription = "Allow ${tool.name}" },
                    )
                } } else null,
            )
        }
    }
}

// ================================================================ Server detail

@Composable
fun McpServerPage(
    state: CapabilitiesUiState,
    serverId: String,
    onToggle: (Boolean) -> Unit,
    onTest: () -> Unit,
    onToggleTool: (String, Boolean) -> Unit,
    onToggleAgent: (String, Boolean) -> Unit,
    onReplaceToken: (String) -> Unit,
    onDelete: () -> Unit,
    onDismissMessage: () -> Unit,
    onRetry: () -> Unit,
    onSignIn: () -> Unit = {},
    onSignOut: () -> Unit = {},
) {
    val row = state.server(serverId)
    var confirmDelete by rememberSaveable { mutableStateOf(false) }
    var tokenDialog by rememberSaveable { mutableStateOf(false) }
    val busy = serverId in state.mcpBusy
    val canAct = state.connected && !busy

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        CapConnectionStrip(state.connection, onRetry, "MCP servers")
        CapMessage(state.mcpNotice, state.mcpError, onDismissMessage)
        if (row == null) {
            EmptyState(title = "Server removed", body = "This server is no longer configured.")
            return@Column
        }
        val probe = state.probes[serverId]
        val status = serverStatus(row, probe)

        Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHigh, modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Led(status.color)
                    Text(status.word, style = MaterialTheme.typography.titleMedium)
                }
                Text(
                    when {
                        !row.enabled -> "Turned off. Agents can't use it."
                        probe == null || probe.state == ProbeState.CHECKING -> "Listing tools…"
                        probe.state == ProbeState.OK -> "${plural(probe.tools.size, "tool")} found${probe.transport?.let { " over ${mcpTransportLabel(it)}" } ?: ""}."
                        else -> probe.error ?: "Connection failed."
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (row.enabled) {
                    PaButton(
                        if (probe?.state == ProbeState.CHECKING) "Testing…" else "Test connection",
                        onTest,
                        kind = PaButtonKind.TONAL,
                        enabled = state.connected && probe?.state != ProbeState.CHECKING,
                        leadingIcon = { Icon(painterResource(R.drawable.ms_network_check), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)); Spacer(Modifier.width(8.dp)) },
                    )
                }
            }
        }

        aggregatorFor(row.url)?.let { AggregatorPrivacyCard(it) }

        PaListGroup {
            PaListItem(
                headline = "Turned on",
                supporting = "Off disconnects it for every agent",
                index = 0,
                count = 1,
                onClick = if (canAct) { { onToggle(!row.enabled) } } else null,
                trailing = { Switch(checked = row.enabled, onCheckedChange = onToggle, enabled = canAct, modifier = Modifier.semantics { contentDescription = "${row.name} on" }) },
            )
        }

        CapSection("Connection")
        PaListGroup {
            PaListItem(
                headline = "Address",
                supporting = row.url.orEmpty(),
                index = 0,
                count = 3,
                leading = { Icon(painterResource(R.drawable.ms_add_link), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
            )
            PaListItem(
                headline = "Transport",
                supporting = row.transportLabel,
                index = 1,
                count = 3,
                leading = { Icon(painterResource(R.drawable.ms_dns), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
            )
            PaListItem(
                headline = "Sign-in",
                supporting = when {
                    row.auth == "oauth" && row.signedIn -> "Signed in by browser, stored encrypted on this phone"
                    row.auth == "oauth" -> "Browser sign-in needed"
                    row.hasToken -> "Token, stored encrypted on this phone"
                    row.auth == "token" -> "Token needed"
                    else -> "None"
                },
                index = 2,
                count = 3,
                leading = { Icon(painterResource(R.drawable.ms_lock), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                trailing = {
                    when {
                        row.auth == "oauth" && row.signedIn -> TextButton(onClick = onSignOut, enabled = canAct) { Text("Sign out") }
                        row.auth == "oauth" -> TextButton(onClick = onSignIn, enabled = canAct) { Text("Sign in") }
                        else -> TextButton(onClick = { tokenDialog = true }, enabled = canAct) { Text(if (row.hasToken) "Replace" else "Add token") }
                    }
                },
            )
        }

        if (probe?.state == ProbeState.OK && probe.tools.isNotEmpty()) {
            CapSection("Tools agents may use")
            ToolList(probe.tools, row.allowedTools, enabled = canAct && row.enabled, onToggle = onToggleTool)
            CapNote("Turning a tool off here hides it from every agent. Tools that change things always ask you first.")
        }

        val users = state.serverAgents[serverId].orEmpty()
        CapSection("Used by ${plural(users.size, "agent")}")
        AgentChips(state.agents, users, { id -> onToggleAgent(id, id !in users) }, enabled = state.connected)
        CapNote("Attached agents get the read tools. Give an agent write tools from its own settings.")

        Spacer(Modifier.size(8.dp))
        PaButton("Remove server", { confirmDelete = true }, kind = PaButtonKind.DANGER_OUTLINED, enabled = canAct)
    }

    if (confirmDelete && row != null) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Remove ${row.name}?") },
            text = { Text("It is detached from every agent${if (row.hasToken) " and its stored token is deleted" else ""}.") },
            confirmButton = {
                TextButton(onClick = { confirmDelete = false; onDelete() }, colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error)) {
                    Text(if (row.hasToken) "Remove server and token" else "Remove server")
                }
            },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Keep") } },
        )
    }
    if (tokenDialog && row != null) {
        var token by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { tokenDialog = false },
            title = { Text(if (row.hasToken) "Replace token" else "Add token") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = token,
                        onValueChange = { token = it },
                        label = { Text("Token") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                    )
                    Text("Stored encrypted on this phone. It is never shown again.", style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Default)
                }
            },
            confirmButton = { TextButton(onClick = { tokenDialog = false; onReplaceToken(token) }, enabled = token.isNotBlank()) { Text("Save") } },
            dismissButton = { TextButton(onClick = { tokenDialog = false }) { Text("Cancel") } },
        )
    }
}
