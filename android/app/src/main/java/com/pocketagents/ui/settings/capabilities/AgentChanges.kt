package com.pocketagents.ui.settings.capabilities

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.TextButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.components.EmptyState
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.theme.PaIconSize
import java.text.DateFormat
import java.util.Date

/**
 * R6 Settings › Connections & abilities › Changes made by agents: every self-setup change an
 * agent made after the owner approved it (prototype pAgentChanges). Undo puts back what was there.
 */
@Composable
fun AgentChangesPage(
    state: CapabilitiesUiState,
    onUndo: (String) -> Unit,
    onSignIn: (String) -> Unit,
    onRetry: () -> Unit,
    onDismissMessage: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        CapConnectionStrip(state.connection, onRetry, "changes")
        CapMessage(state.changesNotice, state.changesError, onDismissMessage)
        CapNote("Agents with Self-setup on can propose skills, MCP servers, tools and jobs for themselves. Each change here was approved by you. Undo puts back what was there before.")
        when {
            !state.agentChangesLoaded -> CircularProgressIndicator(Modifier.size(24.dp))
            state.agentChanges.isEmpty() -> EmptyState(
                title = "No changes yet",
                body = "Turn on Self-setup for an agent in its Built-in tools.",
            )
            else -> PaListGroup {
                val n = state.agentChanges.size
                state.agentChanges.forEachIndexed { i, c ->
                    val busy = c.id in state.changeBusy
                    PaListItem(
                        headline = c.title,
                        supporting = listOfNotNull(
                            c.agentName,
                            when2(c.createdAt),
                            c.undoneAt?.let { "Undone ${when2(it)}" },
                            c.undoNote,
                        ).joinToString(" · "),
                        index = i,
                        count = n,
                        enabled = c.undoneAt == null,
                        leading = { Icon(painterResource(iconFor(c.kind)), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                        trailing = if (c.undoneAt == null) {
                            {
                                // An added server that still needs sign-in: the R3 browser sign-in.
                                val server = if (c.kind == "mcp_add" && c.signInNeeded) state.server(c.targetId) else null
                                if (server != null && !server.signedIn && !busy) {
                                    TextButton(onClick = { onSignIn(server.id) }, enabled = state.connected && server.id !in state.mcpBusy) {
                                        Icon(painterResource(R.drawable.ms_login), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
                                        Text("Sign in", modifier = Modifier.semantics { contentDescription = "Sign in to ${server.name}" })
                                    }
                                }
                                if (busy) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                                else TextButton(
                                    onClick = { onUndo(c.id) },
                                    enabled = state.connected,
                                    modifier = Modifier.semantics { contentDescription = "Undo: ${c.title}" },
                                ) {
                                    Icon(painterResource(R.drawable.ms_undo), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
                                    Text("Undo", modifier = Modifier.semantics { })
                                }
                            }
                        } else null,
                    )
                }
            }
        }
    }
}

private fun iconFor(kind: String): Int = when (kind) {
    "skill_create", "skill_update" -> R.drawable.ms_extension
    "mcp_add" -> R.drawable.ms_hub
    "tools_grant" -> R.drawable.ms_build
    "job_create", "job_stop" -> R.drawable.ms_event_repeat
    else -> R.drawable.ms_history
}

private fun when2(at: Long): String =
    if (at <= 0L) "" else DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(at))
