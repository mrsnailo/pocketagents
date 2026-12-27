package com.pocketagents.ui.attach

import androidx.compose.foundation.layout.Arrangement
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.R
import com.pocketagents.ui.AgentAvatarBadge
import com.pocketagents.ui.AgentItem
import com.pocketagents.ui.avatarFor
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.components.SectionHeader
import com.pocketagents.ui.projects.detail.NoteText

/**
 * Another app shared text, a link or files into PocketAgents. Shows what arrived and the
 * agents; picking one opens its chat with the content in the composer. Nothing is sent here.
 */
@Composable
fun ShareScreen(
    payload: SharePayload,
    agents: List<AgentItem>,
    projectName: String,
    onPick: (AgentItem) -> Unit,
    onCancel: () -> Unit,
) {
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onCancel) {
                Icon(painterResource(R.drawable.ms_close), contentDescription = "Cancel")
            }
            Text(
                "Share to an agent",
                style = MaterialTheme.typography.titleLarge,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.padding(start = 4.dp).semantics { heading() },
            )
        }
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            item(key = "from") { SectionHeader(ShareFormat.fromLine(payload)) }
            item(key = "preview") { SharePreview(payload) }
            item(key = "to") { SectionHeader("Send to", modifier = Modifier.padding(top = 8.dp)) }
            if (agents.isEmpty()) {
                item(key = "none") { NoteText("No agents yet. Create one from Home, then share again.") }
            }
            itemsIndexed(agents, key = { _, a -> a.id }) { i, agent ->
                PaListItem(
                    headline = agent.name,
                    supporting = agent.description.takeIf { it.isNotBlank() },
                    index = i,
                    count = agents.size,
                    leading = { AgentAvatarBadge(avatarFor(agent), size = 40.dp) },
                    onClick = { onPick(agent) },
                )
            }
            item(key = "note") { NoteText(ShareFormat.note(payload, projectName), modifier = Modifier.padding(top = 12.dp)) }
        }
    }
}

@Composable
private fun SharePreview(payload: SharePayload) {
    Surface(
        shape = RoundedCornerShape(20.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (payload.uris.isNotEmpty()) {
                val count = payload.uris.size
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Icon(
                        painterResource(R.drawable.ms_attach_file),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(PaIconSize.Standard),
                    )
                    Text(if (count == 1) "1 file" else "$count files", style = MaterialTheme.typography.titleSmall)
                }
            }
            if (payload.isLink) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Icon(
                        painterResource(R.drawable.ms_language),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(PaIconSize.Standard),
                    )
                    Text(
                        payload.title.ifBlank { "Link" },
                        style = MaterialTheme.typography.titleSmall,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(payload.text, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, lineHeight = 18.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else if (payload.text.isNotBlank()) {
                Text(payload.text, style = MaterialTheme.typography.bodyMedium, maxLines = 8, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
