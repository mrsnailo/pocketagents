package com.pocketagents.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.theme.LocalPaColors

enum class AskTier { EXT, WRITE, DEL }

fun askTierFor(request: ApprovalRequest): AskTier {
    val kind = request.kind.lowercase()
    val riskTier = listOf("riskTier", "risk_tier", "risk").firstNotNullOfOrNull { key ->
        request.payload.takeIf { it.has(key) }?.optString(key)?.lowercase()?.takeIf { it.isNotBlank() }
    }
    return when {
        kind == "destructive" || kind == "del" || riskTier == "destructive" || riskTier == "del" -> AskTier.DEL
        kind == "ext" || kind == "external" || riskTier == "ext" || riskTier == "external" -> AskTier.EXT
        else -> AskTier.WRITE
    }
}

@Composable
fun AskCard(
    request: ApprovalRequest,
    modifier: Modifier = Modifier,
    tier: AskTier = askTierFor(request),
    /** R6 `setup_tools`: the tools ticked so far, and how a tick changes. */
    selected: Set<String> = emptySet(),
    onToggleChoice: ((String) -> Unit)? = null,
    actions: (@Composable RowScope.() -> Unit)? = null,
) {
    val container: androidx.compose.ui.graphics.Color
    val content: androidx.compose.ui.graphics.Color
    when (tier) {
        AskTier.EXT -> {
            container = LocalPaColors.current.askContainer
            content = LocalPaColors.current.onAskContainer
        }
        AskTier.WRITE -> {
            container = MaterialTheme.colorScheme.surfaceContainerLow
            content = MaterialTheme.colorScheme.onSurface
        }
        AskTier.DEL -> {
            container = MaterialTheme.colorScheme.errorContainer
            content = MaterialTheme.colorScheme.onErrorContainer
        }
    }
    Card(
        modifier = modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = container, contentColor = content),
        shape = androidx.compose.foundation.shape.RoundedCornerShape(28.dp),
    ) {
        val copy = com.pocketagents.approvals.AskCopy.describe(
            request.kind, request.toolName, request.summary, request.payload, request.agentName, request.prompt,
        )
        Column(modifier = Modifier.padding(16.dp)) {
            Text(
                text = copy.title,
                style = MaterialTheme.typography.titleMedium,
                color = content,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
            copy.detail?.let { detail ->
                Text(
                    text = detail,
                    style = MaterialTheme.typography.bodyMedium,
                    color = content.copy(alpha = 0.85f),
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
            if (copy.lines.isNotEmpty()) {
                Column(
                    modifier = Modifier.padding(top = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    copy.lines.forEach { line ->
                        Text(
                            text = line,
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = com.pocketagents.ui.theme.JetBrainsMonoFamily),
                            color = content.copy(alpha = 0.9f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            AskExtras(copy, content, key = request.approvalId, selected = selected, onToggleChoice = onToggleChoice)
            com.pocketagents.approvals.AskCopy.kindLabel(request.kind, request.toolName)?.let { label ->
                Text(
                    text = label,
                    style = MaterialTheme.typography.bodySmall,
                    color = content.copy(alpha = 0.85f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
            copy.chip?.let { chip ->
                androidx.compose.material3.Surface(
                    shape = androidx.compose.foundation.shape.RoundedCornerShape(8.dp),
                    color = content.copy(alpha = 0.12f),
                    contentColor = content,
                    modifier = Modifier.padding(top = 8.dp),
                ) {
                    Text(chip, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp))
                }
            }
            actions?.let { slot ->
                @OptIn(ExperimentalLayoutApi::class)
                FlowRow(
                    modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
                    horizontalArrangement = Arrangement.End,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) { slot() }
            }
        }
    }
}
