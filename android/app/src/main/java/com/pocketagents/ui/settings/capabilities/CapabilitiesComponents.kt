package com.pocketagents.ui.settings.capabilities

import androidx.compose.foundation.layout.Arrangement
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.pocketagents.R

/** Section label used across the Skills/MCP pages (matches Settings General). */
@Composable
internal fun CapSection(title: String, modifier: Modifier = Modifier) {
    Text(
        text = title,
        style = MaterialTheme.typography.labelLarge,
        color = MaterialTheme.colorScheme.primary,
        modifier = modifier.padding(top = 8.dp).semantics { heading() },
    )
}

@Composable
internal fun CapNote(text: String, modifier: Modifier = Modifier) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = modifier)
}

/** Runtime connection strip: a spinner while connecting, Retry when lost. */
@Composable
internal fun CapConnectionStrip(connection: String, onRetry: () -> Unit, what: String) {
    if (connection == "connected") return
    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHighest, modifier = Modifier.fillMaxWidth()) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            if (connection == "connecting") {
                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                Text("Starting your agents…", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(vertical = 12.dp))
            } else {
                Text("Your agents are not running yet. Retry to manage $what.", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                TextButton(onClick = onRetry) { Text("Retry") }
            }
        }
    }
}

/** One-line result of the last action: a neutral notice or an error, dismissable, announced politely. */
@Composable
internal fun CapMessage(notice: String?, error: String?, onDismiss: () -> Unit) {
    val text = error ?: notice ?: return
    val isError = error != null
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = if (isError) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.secondaryContainer,
        modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Row(Modifier.padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(
                painterResource(if (isError) R.drawable.ms_error else R.drawable.ms_check_circle),
                contentDescription = if (isError) "Error" else "Done",
                tint = if (isError) MaterialTheme.colorScheme.onErrorContainer else MaterialTheme.colorScheme.onSecondaryContainer,
                modifier = Modifier.size(PaIconSize.Button),
            )
            Text(
                text,
                style = MaterialTheme.typography.bodyMedium,
                color = if (isError) MaterialTheme.colorScheme.onErrorContainer else MaterialTheme.colorScheme.onSecondaryContainer,
                modifier = Modifier.weight(1f).padding(horizontal = 12.dp, vertical = 12.dp),
            )
            TextButton(onClick = onDismiss) { Text("Dismiss") }
        }
    }
}

/** Inline error under a field; announced as it appears (spec §3.7 role=alert). */
@Composable
internal fun CapFieldError(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Assertive },
    )
}

/** Status line with icon and word (never colour alone). */
@Composable
internal fun CapCheckLine(kind: CheckKind, text: String) {
    val (icon, tint) = when (kind) {
        CheckKind.OK -> R.drawable.ms_check_circle to MaterialTheme.colorScheme.primary
        CheckKind.WARN -> R.drawable.ms_info to MaterialTheme.colorScheme.tertiary
        CheckKind.ERROR -> R.drawable.ms_error to MaterialTheme.colorScheme.error
        CheckKind.INFO -> R.drawable.ms_info to MaterialTheme.colorScheme.onSurfaceVariant
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 4.dp)) {
        val word = when (kind) { CheckKind.OK -> "Passed"; CheckKind.WARN -> "Warning"; CheckKind.ERROR -> "Failed"; CheckKind.INFO -> null }
        Icon(painterResource(icon), contentDescription = word, tint = tint, modifier = Modifier.size(PaIconSize.Meta))
        Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

internal enum class CheckKind { OK, WARN, ERROR, INFO }

@Composable
internal fun CapTag(text: String, mono: Boolean = false, color: Color = MaterialTheme.colorScheme.surfaceContainerHighest) {
    Surface(shape = RoundedCornerShape(6.dp), color = color) {
        Text(
            text,
            style = if (mono) MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace) else MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        )
    }
}

/** Agent picker chips ("Give it to" / "Used by"). Toggling acts immediately where the caller says so. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AgentChips(
    agents: List<AgentRefUi>,
    selected: Set<String>,
    onToggle: (String) -> Unit,
    enabled: Boolean = true,
) {
    if (agents.isEmpty()) {
        CapNote("No agents yet.")
        return
    }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        agents.forEach { agent ->
            val on = agent.id in selected
            FilterChip(
                selected = on,
                onClick = { onToggle(agent.id) },
                enabled = enabled,
                label = { Text(agent.name) },
                leadingIcon = if (on) { { Icon(painterResource(R.drawable.ms_check), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)) } } else null,
            )
        }
    }
}

internal fun plural(n: Int, word: String): String = if (n == 1) "1 $word" else "$n ${word}s"
