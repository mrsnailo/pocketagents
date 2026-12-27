package com.pocketagents.ui

import androidx.compose.foundation.BorderStroke
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.R
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.theme.groupItemShape
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Format relative/compact session timestamp matching the prototype:
 * "Today, 00:24", "Yesterday, 23:10", "Nov 5, 14:30" or, for another
 * year, "Nov 5 2025, 14:30". Older dates are formatted from the zoned
 * date-time; a LocalDate has no hour field and would throw.
 */
fun formatSessionTime(
    ms: Long,
    now: Long = System.currentTimeMillis(),
    zone: ZoneId = ZoneId.systemDefault(),
): String {
    if (ms <= 0) return "No messages"
    val at = Instant.ofEpochMilli(ms).atZone(zone)
    val date = at.toLocalDate()
    val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    val timeStr = at.format(DateTimeFormatter.ofPattern("HH:mm", Locale.US))
    return when {
        date == today -> "Today, $timeStr"
        date == today.minusDays(1) -> "Yesterday, $timeStr"
        date.year == today.year -> at.format(DateTimeFormatter.ofPattern("MMM d, HH:mm", Locale.US))
        else -> at.format(DateTimeFormatter.ofPattern("MMM d yyyy, HH:mm", Locale.US))
    }
}

/**
 * M3 Expressive Overflow bottom sheet for ChatScreen matching prototype screen 03.
 */
@Composable
fun ChatOverflowSheet(
    agent: AgentItem,
    sessions: List<SessionItem>,
    activeSessionId: String,
    onClose: () -> Unit,
    onAgentSettingsClick: () -> Unit,
    onTogglePin: () -> Unit,
    isPinned: Boolean,
    onSessionSelected: (String) -> Unit,
    onCreateSession: () -> Unit,
    modifier: Modifier = Modifier,
    onCompactChat: () -> Unit = {},
    canCompact: Boolean = false,
    onSessionActions: ((SessionItem) -> Unit)? = null,
    changesLine: String? = null,
    changesEnabled: Boolean = false,
    onOpenChanges: () -> Unit = {},
) {
    val actionCount = if (changesLine != null) 4 else 3
    val agentSessions = remember(sessions, agent.id) {
        sessions.filter { it.agentId == agent.id }
    }
    val modelGroupLabel = remember(agent.configJson) {
        val config = runCatching { org.json.JSONObject(agent.configJson) }.getOrNull()
        val group = config?.optString("modelGroup")
        if (group == "@fast" || group == "fast") "Fast models"
        else if (group == "@reasoning" || group == "@pro" || group == "pro") "Pro models"
        else "Fast models"
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 24.dp)
            .padding(top = 8.dp, bottom = 32.dp),
    ) {
        Text(
            text = agent.name,
            style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.SemiBold),
            color = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier.padding(bottom = 16.dp),
        )

        // Actions Group: Agent settings + Pin/Unpin
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            // Row 0: Agent Settings
            val shape0 = groupItemShape(0, actionCount)
            Surface(
                shape = shape0,
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(shape0)
                    .clickable(role = Role.Button, onClick = onAgentSettingsClick),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ms_edit),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(PaIconSize.Standard),
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = stringResource(R.string.chat_agent_settings),
                            style = MaterialTheme.typography.titleSmall,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        Text(
                            text = "${agent.approvalMode.replace('_', ' ').replaceFirstChar { it.uppercase() }}, $modelGroupLabel",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }

            // Row 1: Pin / Unpin
            val shape1 = groupItemShape(1, actionCount)
            Surface(
                shape = shape1,
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(shape1)
                    .clickable(role = Role.Button, onClick = onTogglePin),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ms_push_pin),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(PaIconSize.Standard),
                    )
                    Text(
                        text = if (isPinned) stringResource(R.string.chat_unpin_from_home) else stringResource(R.string.chat_pin_to_home),
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.weight(1f),
                    )
                }
            }

            // Row 2: Compact chat (saved summary of earlier messages; all messages stay visible)
            val shape2 = groupItemShape(2, actionCount)
            val compactAlpha = if (canCompact) 1f else 0.38f
            Surface(
                shape = shape2,
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(shape2)
                    .clickable(enabled = canCompact, role = Role.Button, onClick = onCompactChat),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ms_compress),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = compactAlpha),
                        modifier = Modifier.size(PaIconSize.Standard),
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = stringResource(R.string.chat_compact),
                            style = MaterialTheme.typography.titleSmall,
                            color = MaterialTheme.colorScheme.onSurface.copy(alpha = compactAlpha),
                        )
                        Text(
                            text = stringResource(R.string.chat_compact_sub),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = compactAlpha),
                        )
                    }
                }
            }

            // Row 3: Changes (what this chat changed on its branch)
            if (changesLine != null) {
                val shape3 = groupItemShape(3, actionCount)
                val changesAlpha = if (changesEnabled) 1f else 0.38f
                Surface(
                    shape = shape3,
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(shape3)
                        .clickable(enabled = changesEnabled, role = Role.Button, onClick = onOpenChanges),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ms_difference),
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = changesAlpha),
                            modifier = Modifier.size(PaIconSize.Standard),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "This chat's changes",
                                style = MaterialTheme.typography.titleSmall,
                                color = MaterialTheme.colorScheme.onSurface.copy(alpha = changesAlpha),
                            )
                            Text(
                                text = changesLine,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = changesAlpha),
                            )
                        }
                    }
                }
            }
        }

        Spacer(modifier = Modifier.height(20.dp))

        // Sessions Header
        Text(
            text = stringResource(R.string.chat_sessions_section),
            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(bottom = 8.dp),
        )

        // Sessions Radio Group
        if (agentSessions.isEmpty()) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
            ) {
                Text(
                    text = "No sessions yet",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(16.dp),
                )
            }
        } else {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                agentSessions.forEachIndexed { index, session ->
                    val isActive = session.id == activeSessionId
                    val shape = groupItemShape(index, agentSessions.size)
                    Surface(
                        shape = shape,
                        color = MaterialTheme.colorScheme.surfaceContainerLow,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(shape)
                            .combinedClickable(
                                role = Role.RadioButton,
                                onClick = { onSessionSelected(session.id) },
                                onLongClick = onSessionActions?.let { open -> { open(session) } },
                                onLongClickLabel = "Rename, archive or delete",
                            )
                            .semantics { role = Role.RadioButton },
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 16.dp, end = if (onSessionActions != null) 4.dp else 16.dp, top = 12.dp, bottom = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(16.dp),
                        ) {
                            // Radio Indicator
                            Box(
                                modifier = Modifier
                                    .size(20.dp)
                                    .border(
                                        width = 2.dp,
                                        color = if (isActive) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outline,
                                        shape = CircleShape,
                                    ),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (isActive) {
                                    Box(
                                        modifier = Modifier
                                            .size(10.dp)
                                            .background(MaterialTheme.colorScheme.primary, CircleShape),
                                    )
                                }
                            }

                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = formatSessionTime(session.lastMessageAt),
                                    style = MaterialTheme.typography.titleSmall,
                                    color = MaterialTheme.colorScheme.onSurface,
                                )
                                Text(
                                    text = when {
                                        isActive && session.title.isNotBlank() -> "Current · ${session.title}"
                                        isActive -> "Current session"
                                        else -> session.title.ifBlank { "Session" }
                                    },
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (onSessionActions != null) {
                                IconButton(onClick = { onSessionActions(session) }) {
                                    Icon(
                                        painterResource(R.drawable.ms_more_vert),
                                        contentDescription = "More for ${session.title.ifBlank { formatSessionTime(session.lastMessageAt) }}",
                                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        Spacer(modifier = Modifier.height(16.dp))

        // New Session Button
        PaButton(
            label = stringResource(R.string.chat_new_session),
            onClick = onCreateSession,
            kind = PaButtonKind.TONAL,
            leadingIcon = {
                Icon(
                    painter = painterResource(R.drawable.ms_add),
                    contentDescription = null,
                    modifier = Modifier.size(PaIconSize.Inline).padding(end = 4.dp),
                )
            },
            modifier = Modifier.fillMaxWidth(),
        )
    }
}
