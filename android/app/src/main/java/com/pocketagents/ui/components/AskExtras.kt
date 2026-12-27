package com.pocketagents.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.selection.toggleable
import com.pocketagents.R
import com.pocketagents.approvals.AskText
import com.pocketagents.ui.theme.JetBrainsMonoFamily
import com.pocketagents.ui.theme.PaIconSize

/**
 * R6: the parts of an ask the owner reviews before deciding a self-setup change: warnings
 * (untrusted content, third-party code), the server host, a job's facts, a skill diff, the full
 * text behind a toggle, and the tools to tick. Shared by the chat card and the Asks tab.
 */
@Composable
fun AskExtras(
    copy: AskText,
    content: Color,
    key: String,
    selected: Set<String> = emptySet(),
    onToggleChoice: ((String) -> Unit)? = null,
) {
    copy.host?.let { host ->
        Text(
            host,
            style = MaterialTheme.typography.titleMedium.copy(fontFamily = JetBrainsMonoFamily, fontWeight = FontWeight.SemiBold),
            color = content,
            modifier = Modifier.padding(top = 10.dp),
        )
        copy.hostUrl?.let { url ->
            Text(url, style = MaterialTheme.typography.bodySmall.copy(fontFamily = JetBrainsMonoFamily), color = content.copy(alpha = 0.85f))
        }
    }
    copy.warnings.forEach { warning ->
        Surface(
            color = MaterialTheme.colorScheme.errorContainer,
            contentColor = MaterialTheme.colorScheme.onErrorContainer,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
        ) {
            Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(painterResource(R.drawable.ms_warning), contentDescription = "Warning", modifier = Modifier.size(PaIconSize.Inline))
                Text(warning, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
            }
        }
    }
    if (copy.facts.isNotEmpty()) {
        Column(Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            copy.facts.forEach { (label, value) ->
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, color = content, modifier = Modifier.weight(0.32f))
                    Text(value, style = MaterialTheme.typography.bodyMedium, color = content, modifier = Modifier.weight(0.68f))
                }
            }
        }
    }
    if (copy.choices.isNotEmpty()) {
        Column(Modifier.padding(top = 6.dp)) {
            copy.choices.forEach { choice ->
                val on = choice.id in selected
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp)
                        .toggleable(value = on, enabled = onToggleChoice != null, role = Role.Checkbox) { onToggleChoice?.invoke(choice.id) },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked = on, onCheckedChange = null)
                    Column(Modifier.padding(start = 8.dp)) {
                        Text(choice.label, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold, color = content)
                        choice.detail?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = content.copy(alpha = 0.85f)) }
                    }
                }
            }
        }
    }
    if (copy.diff.isNotEmpty()) {
        CodeBlock(Modifier.padding(top = 10.dp)) {
            copy.diff.forEach { line ->
                val color = when {
                    line.startsWith("+ ") -> MaterialTheme.colorScheme.primary
                    line.startsWith("- ") -> MaterialTheme.colorScheme.error
                    else -> content.copy(alpha = 0.75f)
                }
                Text(line, style = MaterialTheme.typography.bodySmall.copy(fontFamily = JetBrainsMonoFamily), color = color)
            }
        }
    }
    copy.preview?.let { full ->
        // The task of a job is short and always shown; long texts open on request.
        var open by rememberSaveable(key) { mutableStateOf(copy.diff.isEmpty() && copy.facts.isNotEmpty()) }
        TextButton(onClick = { open = !open }, modifier = Modifier.padding(top = 4.dp)) {
            Icon(painterResource(R.drawable.ms_description), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
            Text(
                if (open) "Hide the text" else (copy.previewLabel ?: "Read the whole text"),
                modifier = Modifier.padding(start = 6.dp).semantics { heading() },
                color = content,
            )
        }
        if (open) {
            CodeBlock {
                Text(full, style = MaterialTheme.typography.bodySmall.copy(fontFamily = JetBrainsMonoFamily), color = content)
            }
        }
    }
}

@Composable
private fun CodeBlock(modifier: Modifier = Modifier, body: @Composable () -> Unit) {
    Column(
        modifier
            .fillMaxWidth()
            .heightIn(max = 260.dp)
            .background(MaterialTheme.colorScheme.surfaceContainerHighest, RoundedCornerShape(12.dp))
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 10.dp),
    ) { body() }
}
