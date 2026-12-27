package com.pocketagents.ui

import androidx.compose.runtime.setValue

import androidx.compose.runtime.getValue

import androidx.compose.runtime.mutableStateOf

import androidx.compose.foundation.combinedClickable

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import com.pocketagents.R
import androidx.compose.ui.res.painterResource
import androidx.compose.material3.Icon
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.Row
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.supervisor.LifecycleState
import com.pocketagents.ui.components.AskCard
import com.pocketagents.ui.components.AskTier
import com.pocketagents.ui.components.NodeShape
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.home.HomePresentation
import com.pocketagents.ui.theme.*
import java.util.Locale

/**
 * R3: Renovated Agents (Home) screen.
 *
 * Layout:
 *   - Large top bar "Agents"
 *   - Node card: NodeShape 64dp + state label + detail line → taps open Node
 *   - Top ask card (first pending ask): inline Approve/Decline/Review; DEL shows "Review in Asks"
 *   - "Conversations" section header
 *   - Grouped conversation list: avatar 40dp (12dp radius), name, preview (1 line), time, ask badge
 *   - Empty state: "Create your first agent"
 *   - ExtendedFAB "New chat" → sheet
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(
    snapshot: HealthSnapshot,
    pendingCount: Int,
    onWake: () -> Unit,
    onOpenChat: (String) -> Unit,
    onAsks: () -> Unit,
    onNewChat: (String) -> Unit = onOpenChat,
    onOpenNode: () -> Unit,
    onOpenAgent: () -> Unit,
    onTogglePause: (Boolean) -> Unit,
    onOpenKeySettings: () -> Unit = {},
    agents: List<AgentItem> = emptyList(),
    sessions: List<SessionItem> = emptyList(),
    activeProjectId: String = "",
    /** Active project's name for the project line (opens Projects). Hidden when null. */
    activeProjectName: String? = null,
    onOpenProjects: () -> Unit = {},
    starredAgentIds: Set<String> = emptySet(),
    pendingAgentIds: Set<String> = emptySet(),
    onToggleStarredAgent: (String) -> Unit = {},
    /** Long-press › Agent settings. */
    onOpenAgentSettings: (String) -> Unit = {},
    nextWakeAt: Long? = null,
    spendUsd: Double? = null,
    scheduleLabel: String = "",
    nowMillis: Long = System.currentTimeMillis(),
    // asks
    pendingRequests: List<ApprovalRequest> = emptyList(),
    onApproveAsk: (String) -> Unit = {},
    onDeclineAsk: (String) -> Unit = {},
    // lifecycle
    lifecycleState: LifecycleState = LifecycleState.ASLEEP,
    /** Names of agents with a turn running (R5 status). */
    workingAgents: List<String> = emptyList(),
    /** Home › Results: latest scheduled runs. */
    recentRuns: List<com.pocketagents.ui.home.RunResult> = emptyList(),
    onOpenResult: (com.pocketagents.ui.home.RunResult) -> Unit = {},
    /** Home › Start something: opens a chat with the composer filled. */
    onStarter: (com.pocketagents.ui.home.Starter) -> Unit = {},
    lastRunAt: Long? = null,
    reducedMotion: Boolean? = null,
    modifier: Modifier = Modifier,
) {
    var actionsFor by remember { mutableStateOf<AgentItem?>(null) }
    val sortedAgents = remember(agents, sessions, starredAgentIds) { HomePresentation.conversationOrder(agents, sessions, starredAgentIds) }
    val topAsk = remember(pendingRequests) { HomePresentation.selectTopAsk(pendingRequests) }
    val isDestructiveAsk = remember(topAsk) { topAsk?.let { HomePresentation.isDestructive(it) } ?: false }
    val status = com.pocketagents.ui.home.AgentStatus.of(snapshot.isPaused, workingAgents, pendingAsks = pendingRequests.size)
    val detailLine = com.pocketagents.ui.home.AgentStatus.detail(status, workingAgents, nextWakeAt, nowMillis)

    var showNewChatSheet by remember { mutableStateOf(false) }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        floatingActionButton = {
            ExtendedFloatingActionButton(
                text = { Text("New chat", fontFamily = MaterialTheme.typography.bodyLarge.fontFamily) },
                icon = { Icon(painterResource(R.drawable.ms_edit_square), contentDescription = null) },
                onClick = { showNewChatSheet = true },
                // The extended FAB's label does not reach the accessibility tree on its own.
                modifier = Modifier.semantics { contentDescription = "New chat" },
                containerColor = MaterialTheme.colorScheme.primaryContainer,
                contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
            )
        },
        modifier = modifier,
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(horizontal = 16.dp),
            contentPadding = PaddingValues(bottom = 88.dp),
        ) {
            // Large top bar: "Agents"
            item(key = "topbar") {
                Text(
                    text = "Agents",
                    style = MaterialTheme.typography.headlineLarge,
                    fontWeight = FontWeight.Medium,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.padding(top = 16.dp, bottom = if (activeProjectName != null) 0.dp else 8.dp),
                )
            }

            // Project line: which project these conversations belong to; opens Projects.
            if (activeProjectName != null) {
                item(key = "project_line") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clickable(role = Role.Button, onClickLabel = "Manage projects", onClick = onOpenProjects)
                            .padding(bottom = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "Project · $activeProjectName",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        Icon(
                            painterResource(R.drawable.ms_chevron_right),
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(PaIconSize.Inline),
                        )
                    }
                }
            }

            // Status card: Ready / Working / Paused (opens Status)
            item(key = "node_card") {
                NodeCard(
                    status = status,
                    lifecycleState = com.pocketagents.ui.home.AgentStatus.shapeState(status, lifecycleState),
                    detailLine = detailLine,
                    onClick = onOpenNode,
                    reducedMotion = reducedMotion,
                    modifier = Modifier.padding(bottom = 12.dp),
                )
            }

            // Top ask card
            if (topAsk != null) {
                item(key = "top_ask") {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text("$pendingCount decision${if (pendingCount == 1) "" else "s"} waiting", modifier = Modifier.weight(1f))
                        TextButton(onClick = onAsks) { Text("See all") }
                    }
                    HomeAskCard(
                        request = topAsk,
                        isDestructive = isDestructiveAsk,
                        expired = topAsk.expiresAt > 0 && topAsk.expiresAt <= nowMillis,
                        onApprove = { if (topAsk.expiresAt <= 0 || topAsk.expiresAt > nowMillis) onApproveAsk(topAsk.approvalId) },
                        onDecline = { if (topAsk.expiresAt <= 0 || topAsk.expiresAt > nowMillis) onDeclineAsk(topAsk.approvalId) },
                        onReviewInAsks = onAsks,
                        pendingCount = pendingCount,
                        modifier = Modifier.padding(bottom = 12.dp),
                    )
                }
            }

            // Results: what scheduled runs finished (R5 inbox)
            val results = com.pocketagents.ui.home.HomeInbox.shownResults(recentRuns)
            if (results.isNotEmpty()) {
                item(key = "results_header") { HomeSectionLabel("Results") }
                results.forEachIndexed { i, run ->
                    item(key = "result:${run.id}") {
                        val agentName = agents.firstOrNull { it.id == run.agentId }?.name
                        val failed = run.status == "failed"
                        PaListItem(
                            headline = run.title ?: agentName ?: "Scheduled run",
                            supporting = com.pocketagents.ui.home.HomeInbox.resultLine(run),
                            meta = listOfNotNull(agentName.takeIf { run.title != null }, formatConversationTime(run.at, nowMillis)).joinToString(" · "),
                            leading = {
                                Icon(
                                    painterResource(if (failed) R.drawable.ms_error else if (run.status == "running") R.drawable.ms_progress_activity else R.drawable.ms_check_circle),
                                    contentDescription = if (failed) "Failed" else if (run.status == "running") "Running" else "Done",
                                    tint = if (failed) LocalPaColors.current.ask else MaterialTheme.colorScheme.primary,
                                )
                            },
                            index = i,
                            count = results.size,
                            onClick = { onOpenResult(run) },
                            modifier = Modifier.padding(bottom = 2.dp),
                        )
                    }
                }
                item(key = "results_gap") { Spacer(Modifier.height(12.dp)) }
            }

            // "Conversations" section header
            item(key = "conversations_header") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 4.dp, bottom = 8.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Conversations", style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (agents.isNotEmpty()) {
                        Text("${agents.size}", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }

            // Conversation list
            if (agents.isEmpty()) {
                item(key = "empty") {
                    HomeEmptyState()
                }
            } else {
                item(key = "conv_group_start") { /* open group */ }
                items(sortedAgents, key = { it.id }) { agent ->
                    val latest = ChatViewModel.latestConversation(sessions.filter { it.agentId == agent.id })
                    val preview = latest?.lastMessage?.takeIf { it.isNotBlank() } ?: "No messages"
                    val timeStr = formatConversationTime(
                        latest?.takeIf { it.lastMessage.isNotBlank() }?.lastMessageAt ?: 0L,
                        nowMillis,
                    )
                    val askCount = pendingRequests.count { it.agentId == agent.id }
                    HomeConversationRow(
                        agent = agent,
                        preview = preview,
                        timeStr = timeStr,
                        askCount = askCount,
                        pinned = agent.id in starredAgentIds,
                        index = sortedAgents.indexOf(agent),
                        count = sortedAgents.size,
                        onClick = { onOpenChat(agent.id) },
                        onLongClick = { actionsFor = agent },
                    )
                }
            }

            // Start something: starters with an agent that has the tools for them
            val starters = com.pocketagents.ui.home.HomeInbox.starters(agents)
            if (starters.isNotEmpty()) {
                item(key = "starters_header") { Spacer(Modifier.height(12.dp)); HomeSectionLabel("Start something") }
                starters.forEachIndexed { i, st ->
                    item(key = "starter:${st.title}") {
                        PaListItem(
                            headline = st.title,
                            supporting = "With ${st.agentName}",
                            leading = { Icon(painterResource(st.icon), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                            trailing = { Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                            index = i,
                            count = starters.size,
                            onClick = { onStarter(st) },
                            modifier = Modifier.padding(bottom = 2.dp),
                        )
                    }
                }
            }
        }
    }

    // Long-press on a conversation: quick actions for that agent.
    actionsFor?.let { agent ->
        val pinned = agent.id in starredAgentIds
        ModalBottomSheet(
            onDismissRequest = { actionsFor = null },
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ) {
            Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 24.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
                    modifier = Modifier.padding(bottom = 12.dp)) {
                    AgentAvatarBadge(avatarFor(agent), 40.dp)
                    Column(Modifier.weight(1f)) {
                        Text(agent.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (agent.description.isNotBlank()) {
                            Text(agent.description, style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                val actions = listOf(
                    Triple(if (pinned) "Unpin" else "Pin to top", R.drawable.ms_push_pin) { onToggleStarredAgent(agent.id) },
                    Triple("New chat", R.drawable.ms_add) { onNewChat(agent.id) },
                    Triple("Agent settings", R.drawable.ms_edit_square) { onOpenAgentSettings(agent.id) },
                )
                actions.forEachIndexed { i, (label, icon, run) ->
                    com.pocketagents.ui.components.PaListItem(
                        headline = label,
                        index = i, count = actions.size,
                        leading = { Icon(painterResource(icon), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                        onClick = { actionsFor = null; run() },
                    )
                }
            }
        }
    }

    // New chat bottom sheet
    if (showNewChatSheet) {
        ModalBottomSheet(
            onDismissRequest = { showNewChatSheet = false },
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ) {
            Column(Modifier.padding(horizontal = 16.dp).padding(bottom = 32.dp)) {
                Text(
                    "New chat",
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.Medium,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.padding(bottom = 4.dp),
                )
                Text(
                    "Starts a fresh session. Earlier sessions stay in the chat menu.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(bottom = 16.dp),
                )
                PaListGroup {
                    agents.forEachIndexed { index, agent ->
                        PaListItem(
                            headline = agent.name,
                            supporting = agent.description.takeIf { it.isNotBlank() },
                            index = index,
                            count = agents.size + 1,
                            leading = {
                                Box(
                                    Modifier
                                        .size(40.dp)
                                        .clip(RoundedCornerShape(12.dp))
                                ) { AgentAvatarBadge(avatarFor(agent), 40.dp) }
                            },
                            onClick = {
                                showNewChatSheet = false
                                onNewChat(agent.id)
                            },
                        )
                    }
                    PaListItem(
                        headline = "Create an agent",
                        index = agents.size,
                        count = agents.size + 1,
                        leading = {
                            Box(
                                Modifier
                                    .size(40.dp)
                                    .background(
                                        MaterialTheme.colorScheme.surfaceContainerHigh,
                                        RoundedCornerShape(12.dp),
                                    ),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(painterResource(R.drawable.ms_add), contentDescription = null,
                                    tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(PaIconSize.Button))
                            }
                        },
                        onClick = {
                            showNewChatSheet = false
                            onOpenAgent()
                        },
                    )
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Node card
// ---------------------------------------------------------------------------

@Composable
private fun NodeCard(
    status: com.pocketagents.ui.home.AgentStatus,
    lifecycleState: LifecycleState,
    detailLine: String,
    onClick: () -> Unit,
    reducedMotion: Boolean? = null,
    modifier: Modifier = Modifier,
) {
    Surface(
        onClick = onClick,
        modifier = modifier.fillMaxWidth().semantics {
            role = Role.Button
            contentDescription = "Status: ${status.label}. ${detailLine.removeSuffix(".")}. Open status"
        },
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(28.dp),
        tonalElevation = 0.dp,
    ) {
        Row(
            modifier = Modifier.padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            NodeShape(
                state = lifecycleState,
                size = 64.dp,
                reducedMotion = reducedMotion,
                modifier = Modifier.size(64.dp),
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = status.label,
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = detailLine,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(
                painter = painterResource(R.drawable.ms_chevron_right),
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

// ---------------------------------------------------------------------------
// Home ask card
// ---------------------------------------------------------------------------

@Composable
private fun HomeAskCard(
    request: ApprovalRequest,
    isDestructive: Boolean,
    expired: Boolean,
    onApprove: () -> Unit,
    onDecline: () -> Unit,
    onReviewInAsks: () -> Unit,
    pendingCount: Int,
    modifier: Modifier = Modifier,
) {
    AskCard(
        request = request,
        modifier = modifier,
        tier = when {
            isDestructive -> AskTier.DEL
            request.kind.lowercase() in listOf("ext", "external") -> AskTier.EXT
            else -> AskTier.WRITE
        },
        actions = {
            if (isDestructive) {
                PaButton(
                    label = "Review in Asks",
                    kind = PaButtonKind.FILLED,
                    onClick = onReviewInAsks,
                )
            } else {
                PaButton(label = "Decline", kind = PaButtonKind.TEXT, onClick = onDecline, enabled = !expired)
                Spacer(Modifier.width(4.dp))
                PaButton(
                    label = if (request.kind.lowercase() in listOf("ext", "external")) "Approve and send" else "Approve",
                    kind = PaButtonKind.FILLED,
                    onClick = onApprove,
                    enabled = !expired,
                )
            }
        },
    )
}

// ---------------------------------------------------------------------------
// Conversation row
// ---------------------------------------------------------------------------

@Composable
private fun HomeConversationRow(
    agent: AgentItem,
    preview: String,
    timeStr: String,
    askCount: Int,
    pinned: Boolean,
    index: Int,
    count: Int,
    onClick: () -> Unit,
    onLongClick: () -> Unit = {},
) {
    val haptics = androidx.compose.ui.platform.LocalHapticFeedback.current
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = com.pocketagents.ui.theme.groupItemShape(index, count),
        modifier = Modifier
            .padding(bottom = 2.dp)
            .clip(com.pocketagents.ui.theme.groupItemShape(index, count))
            .combinedClickable(
                onClick = onClick,
                onLongClick = {
                    haptics.performHapticFeedback(androidx.compose.ui.hapticfeedback.HapticFeedbackType.LongPress)
                    onLongClick()
                },
                onLongClickLabel = "More actions for ${agent.name}",
            ),
    ) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Avatar 40dp, 12dp radius
                Box(
                    Modifier
                        .size(40.dp)
                        .clip(RoundedCornerShape(12.dp))
                ) { AgentAvatarBadge(avatarFor(agent), 40.dp) }

                // Name + preview
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = agent.name,
                            style = MaterialTheme.typography.bodyLarge,
                            fontWeight = FontWeight.Medium,
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (pinned) {
                            Spacer(Modifier.width(6.dp))
                            Icon(
                                painter = painterResource(R.drawable.ms_push_pin),
                                contentDescription = "Pinned",
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(PaIconSize.Meta),
                            )
                        }
                    }
                    Text(
                        text = preview,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                // Time
                Text(timeStr, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal, color = MaterialTheme.colorScheme.onSurfaceVariant)

                // Ask badge
                if (askCount > 0) {
                    Surface(
                        color = LocalPaColors.current.ask,
                        shape = RoundedCornerShape(50),
                        modifier = Modifier.semantics {
                            contentDescription = "$askCount pending asks for ${agent.name}"
                        },
                    ) {
                        Text(
                            text = "$askCount",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Bold,
                            color = LocalPaColors.current.onAsk,
                            modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                        )
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Empty state
// ---------------------------------------------------------------------------

@Composable
private fun HomeEmptyState() {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 48.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = "Create your first agent",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.Medium,
            color = MaterialTheme.colorScheme.onSurface,
        )
        Text(
            text = "Agents run tasks on your phone, check in on your behalf, and ask before acting.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 32.dp),
            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
        )
    }
}

@Composable
private fun HomeSectionLabel(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodyMedium,
        fontWeight = FontWeight.Medium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(top = 4.dp, bottom = 8.dp),
    )
}
