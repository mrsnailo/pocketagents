package com.pocketagents.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.pocketagents.R
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.components.*
import com.pocketagents.ui.home.HomePresentation
import com.pocketagents.ui.theme.*
import kotlinx.coroutines.delay

data class RecentDecision(
    val title: String,
    val approved: Boolean,
    val timeStr: String,
)

/**
 * Renovated Asks screen per §R4 and prototype screen 04.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AsksScreen(
    requests: List<ApprovalRequest>,
    onApprove: (String) -> Unit,
    onDecline: (String) -> Unit,
    onOpenChat: (() -> Unit)? = null,
    onReviewRequest: ((ApprovalRequest) -> Unit)? = null,
    onOpenAgentSettings: () -> Unit = {},
    recentDecisions: List<RecentDecision> = emptyList(),
    agentNames: Map<String, String> = emptyMap(),
    modifier: Modifier = Modifier,
    /** R6 tool request: approve only the tools left ticked (same as the chat card). */
    onApproveWith: ((String, List<String>) -> Unit)? = null,
) {
    // Unticked tools per tool-request ask; every requested tool starts ticked.
    var unticked by remember { mutableStateOf<Map<String, Set<String>>>(emptyMap()) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(requests) {
        while (true) { now = System.currentTimeMillis(); delay(1000L) }
    }
    // Armed approval for 2-step destructive confirmation
    var armedApprovalId by rememberSaveable { mutableStateOf<String?>(null) }

    // Auto-disarm armed approval after 5s
    LaunchedEffect(armedApprovalId) {
        if (armedApprovalId != null) {
            delay(5000L)
            armedApprovalId = null
        }
    }

    LazyColumn(
        modifier = modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .padding(horizontal = 16.dp),
        contentPadding = PaddingValues(bottom = 32.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // Large top title "Asks"
        item(key = "title") {
            Text(
                text = "Asks",
                style = MaterialTheme.typography.headlineLarge,
                fontWeight = FontWeight.Medium,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.padding(top = 16.dp, bottom = 4.dp),
            )
            if (requests.isNotEmpty()) {
                val n = requests.size
                Text(
                    text = "$n decision${if (n == 1) "" else "s"} waiting. The most urgent is first.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(bottom = 8.dp),
                )
            }
        }

        // Empty state
        if (requests.isEmpty()) {
            item(key = "empty") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 48.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    NodeShape(
                        state = com.pocketagents.supervisor.LifecycleState.IDLE,
                        size = 96.dp,
                        modifier = Modifier.size(96.dp),
                    )
                    Text(
                        text = "Nothing waiting",
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = "Agents ask here before they send, delete or install anything.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                        modifier = Modifier.padding(horizontal = 32.dp),
                    )
                }
            }
        } else {
            // Cards by tier
            items(com.pocketagents.ui.asks.ApprovalQueue().apply { onSnapshot(requests) }.getOrdered(), key = { it.approvalId }) { req ->
                val isDel = HomePresentation.isDestructive(req)
                val isExt = req.kind.lowercase() in listOf("ext", "external")
                val isArmed = armedApprovalId == req.approvalId

                val tier = when {
                    isDel -> AskTier.DEL
                    isExt -> AskTier.EXT
                    else -> AskTier.WRITE
                }

                // Compute time to expiry
                val expired = req.expiresAt > 0 && req.expiresAt <= now
                val expiryText = if (expired) "Expired" else if (req.expiresAt > 0) {
                    val seconds = ((req.expiresAt - now + 999L) / 1000L).coerceAtLeast(0)
                    "Expires in ${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"
                } else "No expiry supplied"

                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(28.dp),
                    colors = CardDefaults.cardColors(
                        containerColor = when (tier) {
                            AskTier.EXT -> LocalPaColors.current.askContainer
                            AskTier.DEL -> MaterialTheme.colorScheme.errorContainer
                            AskTier.WRITE -> MaterialTheme.colorScheme.surfaceContainerLow
                        },
                        contentColor = when (tier) {
                            AskTier.EXT -> LocalPaColors.current.onAskContainer
                            AskTier.DEL -> MaterialTheme.colorScheme.onErrorContainer
                            AskTier.WRITE -> MaterialTheme.colorScheme.onSurface
                        },
                    ),
                ) {
                    Column(Modifier.padding(16.dp)) {
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            val askCopy = com.pocketagents.approvals.AskCopy.describe(req.kind, req.toolName, req.summary, req.payload, req.agentName, req.prompt)
                            Text(
                                text = com.pocketagents.approvals.AskCopy.kindLabel(req.kind, req.toolName)
                                    ?: askCopy.chip ?: if (com.pocketagents.approvals.AskCopy.isBrowserAsk(req.kind, req.toolName)) "Browser" else "Approval",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.Bold,
                            )
                            run {
                                Text(
                                    text = expiryText,
                                    style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal,
                                )
                            }
                        }

                        Spacer(Modifier.height(8.dp))
                        val askText = com.pocketagents.approvals.AskCopy.describe(
                            req.kind, req.toolName, req.summary, req.payload,
                            req.agentName ?: req.agentId?.let { agentNames[it] }, req.prompt,
                        )
                        Text(
                            text = askText.title,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                        askText.detail?.let { Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 4.dp)) }
                        // Git asks: the commits being pushed/merged (monospace, capped by AskCopy).
                        askText.lines.forEach { line ->
                            Text(
                                line,
                                style = MaterialTheme.typography.bodySmall.copy(fontFamily = com.pocketagents.ui.theme.JetBrainsMonoFamily),
                                maxLines = 1,
                                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                                modifier = Modifier.padding(top = 2.dp),
                            )
                        }

                        val off = unticked[req.approvalId].orEmpty()
                        val ticked = askText.choices.map { it.id }.filter { it !in off }
                        com.pocketagents.ui.components.AskExtras(askText, androidx.compose.material3.LocalContentColor.current, key = req.approvalId,
                            selected = ticked.toSet(),
                            onToggleChoice = if (askText.choices.isNotEmpty() && onApproveWith != null) { id ->
                                unticked = unticked + (req.approvalId to (if (id in off) off - id else off + id))
                            } else null)
                        Text("From ${req.agentName ?: req.agentId?.let { agentNames[it] ?: it } ?: "unknown agent"}",
                            modifier = Modifier.padding(top = 8.dp))
                        Text(when { isDel -> "Destructive action"; isExt -> "External action"; else -> "Approval required" },
                            style = MaterialTheme.typography.labelLarge)
                        Text(req.payload.optString("description").takeIf { it.isNotBlank() }
                            ?: req.payload.optString("payloadPreview").takeIf { it.isNotBlank() }
                            ?: "Review this request before allowing the agent to continue.",
                            style = MaterialTheme.typography.bodyMedium)
                        if ((onReviewRequest != null || onOpenChat != null) && req.agentId != null && req.sessionId != null) {
                            TextButton(onClick = { onReviewRequest?.invoke(req) ?: onOpenChat?.invoke() }) { Text("Review in chat") }
                        }

                        if (isArmed) {
                            Spacer(Modifier.height(6.dp))
                            Text(
                                text = "Tap Confirm delete to go ahead.",
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.SemiBold,
                                color = MaterialTheme.colorScheme.error,
                            )
                        }

                        Spacer(Modifier.height(14.dp))
                        FlowRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.End,
                        ) {
                            // Decline button
                            PaButton(
                                label = "Decline",
                                kind = PaButtonKind.TEXT,
                                onClick = { if (!expired) onDecline(req.approvalId) },
                                enabled = !expired,
                            )
                            Spacer(Modifier.width(8.dp))

                            // Approve / Confirm button
                            if (isDel) {
                                if (isArmed) {
                                    PaButton(
                                        label = "Confirm delete",
                                        kind = PaButtonKind.DANGER,
                                        leadingIcon = { Icon(painterResource(R.drawable.ms_delete), contentDescription = null, Modifier.size(PaIconSize.Meta)) },
                                        enabled = !expired,
                                        onClick = {
                                            armedApprovalId = null
                                            onApprove(req.approvalId)
                                        },
                                    )
                                } else {
                                    PaButton(
                                        label = "Approve",
                                        kind = PaButtonKind.DANGER_OUTLINED,
                                        onClick = { armedApprovalId = req.approvalId },
                                        enabled = !expired,
                                    )
                                }
                            } else if (askText.choices.isNotEmpty() && onApproveWith != null) {
                                PaButton(
                                    label = when (ticked.size) { 0 -> "Nothing ticked"; 1 -> "Give 1 tool"; else -> "Give ${ticked.size} tools" },
                                    kind = PaButtonKind.FILLED,
                                    onClick = { onApproveWith(req.approvalId, ticked) },
                                    enabled = !expired && ticked.isNotEmpty(),
                                )
                            } else {
                                PaButton(
                                    label = if (isExt) "Approve and send" else "Approve",
                                    kind = if (isExt) PaButtonKind.ASK else PaButtonKind.FILLED,
                                    onClick = { onApprove(req.approvalId) },
                                    enabled = !expired,
                                )
                            }
                        }
                    }
                }
            }
        }

        // Recent decisions
        if (recentDecisions.isNotEmpty()) {
            item(key = "recent_header") {
                Text(
                    text = "Recent decisions",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 8.dp, bottom = 4.dp),
                )
            }
            item(key = "recent_group") {
                PaListGroup {
                    recentDecisions.forEachIndexed { index, d ->
                        PaListItem(
                            headline = d.title,
                            supporting = if (d.approved) "Approved" else "Declined",
                            meta = d.timeStr,
                            index = index,
                            count = recentDecisions.size,
                            leading = {
                                Icon(
                                    painter = painterResource(if (d.approved) R.drawable.ms_check_circle else R.drawable.ms_block),
                                    contentDescription = null,
                                    tint = if (d.approved) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
                                    modifier = Modifier.size(PaIconSize.Button),
                                )
                            },
                        )
                    }
                }
            }
        }

        // "How asking works" card
        item(key = "how_asking_works") {
            OutlinedCard(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp),
                shape = RoundedCornerShape(20.dp),
            ) {
                Column(Modifier.padding(16.dp)) {
                    Text(
                        text = "How asking works",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Medium,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "Sends and deletes always ask. Installs ask once. Each decision is saved to the audit log with the exact request.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(10.dp))
                    PaButton(
                        label = "Change per agent",
                        kind = PaButtonKind.TEXT,
                        onClick = onOpenAgentSettings,
                    )
                }
            }
        }
    }
}
