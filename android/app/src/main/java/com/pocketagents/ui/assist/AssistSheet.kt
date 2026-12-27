package com.pocketagents.ui.assist

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.assist.AssistState
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonGroup
import com.pocketagents.ui.components.PaButtonGroupOption
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaFilterChip

/** Actions in sheet order: [id, label, icon]. Tones are a second row. */
val ASSIST_ACTIONS = listOf(
    Triple("fix", "Fix spelling", R.drawable.ms_spellcheck),
    Triple("improve", "Improve", R.drawable.ms_auto_fix_high),
    Triple("rephrase", "Rephrase", R.drawable.ms_autorenew),
    Triple("shorter", "Shorter", R.drawable.ms_short_text),
)
val ASSIST_TONES = listOf("professional" to "Professional", "friendly" to "Friendly", "casual" to "Casual")

/** Words of [result] that are not in [original] (case and punctuation ignored), for Fix spelling. */
fun changedWords(original: String, result: String): Set<Int> {
    fun norm(w: String) = w.lowercase().filter { it.isLetterOrDigit() || it == '\'' }
    val before = original.split(Regex("\\s+")).map(::norm).toSet()
    return result.split(' ').mapIndexedNotNull { i, w -> if (norm(w) !in before) i else null }.toSet()
}

/**
 * Bottom sheet over the app the owner is typing in (design/PocketAgents — Mobile UI
 * Prototype.html › Writing assist). Streams the rewrite; nothing touches the field until Replace.
 */
@Composable
fun AssistSheet(
    state: AssistState,
    onRun: (action: String, tone: String?) -> Unit,
    onStop: () -> Unit,
    onReplace: () -> Unit,
    onCopy: () -> Unit,
    onHideInApp: () -> Unit,
    onOpenSettings: () -> Unit,
    onDismiss: () -> Unit,
) {
    var tonesOpen by remember { mutableStateOf(state.action == "tone") }
    Box(
        Modifier
            .fillMaxSize()
            .background(Color.Black.copy(alpha = 0.32f))
            .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null, onClickLabel = "Close", onClick = onDismiss),
        contentAlignment = Alignment.BottomCenter,
    ) {
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
            modifier = Modifier
                .fillMaxWidth()
                .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) { },
        ) {
            Column(
                Modifier
                    .navigationBarsPadding()
                    .padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 16.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.align(Alignment.CenterHorizontally).padding(vertical = 8.dp).size(width = 32.dp, height = 4.dp)
                    .background(MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.4f), RoundedCornerShape(2.dp)))
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("Writing assist", style = MaterialTheme.typography.headlineSmall)
                    Text(
                        state.modelLabel?.let { "Sent to $it when you tap. Not stored." } ?: "Text leaves the phone only when you tap.",
                        style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                if (state.needsSetup) {
                    SetupCard(onOpenSettings)
                    return@Column
                }

                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    ASSIST_ACTIONS.forEach { (id, label, _) ->
                        PaFilterChip(label = label, selected = state.action == id, onClick = { tonesOpen = false; onRun(id, null) })
                    }
                    PaFilterChip(label = if (tonesOpen) "Tone ▴" else "Tone ▾", selected = tonesOpen || state.action == "tone", onClick = { tonesOpen = !tonesOpen })
                }
                if (tonesOpen) {
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        ASSIST_TONES.forEach { (id, label) ->
                            PaFilterChip(label = label, selected = state.action == "tone" && state.tone == id, onClick = { onRun("tone", id) })
                        }
                    }
                }

                Preview(state)

                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End), verticalAlignment = Alignment.CenterVertically) {
                    if (state.streaming) {
                        PaButton(label = "Stop", onClick = onStop, kind = PaButtonKind.TEXT, height = 48.dp)
                    } else {
                        PaButton(label = "Retry", onClick = { onRun(state.action, state.tone) }, kind = PaButtonKind.TEXT, height = 48.dp)
                        PaButton(label = "Copy", onClick = onCopy, kind = PaButtonKind.OUTLINED, height = 48.dp, enabled = state.result.isNotBlank())
                    }
                    if (state.canReplace) {
                        PaButton(label = "Replace", onClick = onReplace, height = 48.dp,
                            enabled = !state.streaming && state.result.isNotBlank() && state.error == null)
                    }
                }
                if (!state.canReplace) {
                    Text("This app does not let other apps change the selected text. Copy the result instead.",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (state.fromField) {
                    PaButton(label = "Hide button in this app", onClick = onHideInApp, kind = PaButtonKind.TEXT, height = 48.dp)
                }
            }
        }
    }
}

@Composable
private fun SetupCard(onOpenSettings: () -> Unit) {
    Surface(color = com.pocketagents.ui.theme.LocalPaColors.current.askContainer, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Writing assist is off, or no model is picked yet.", style = MaterialTheme.typography.bodyLarge,
                color = com.pocketagents.ui.theme.LocalPaColors.current.onAskContainer)
            PaButton(label = "Open Settings › Writing assist", onClick = onOpenSettings, height = 48.dp)
        }
    }
}

@Composable
private fun Preview(state: AssistState) {
    val label = when (state.action) {
        "tone" -> ASSIST_TONES.firstOrNull { it.first == state.tone }?.second ?: "Tone"
        else -> ASSIST_ACTIONS.firstOrNull { it.first == state.action }?.second ?: ""
    }
    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth().heightIn(min = 40.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    when {
                        state.waking -> "Waking PocketAgents…"
                        state.streaming -> "$label…"
                        state.error != null -> "Could not rewrite"
                        else -> label
                    },
                    style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (!state.streaming && state.result.isNotBlank() && state.error == null) {
                    PaButtonGroup(
                        options = listOf(PaButtonGroupOption("original", "Original"), PaButtonGroupOption("new", "New")),
                        selectedId = if (state.showOriginal) "original" else "new",
                        onSelect = { state.showOriginal = it == "original" },
                        modifier = Modifier.width(196.dp),
                    )
                }
            }
            val err = state.error
            if (err != null) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(painterResource(R.drawable.ms_error), contentDescription = "Error", tint = MaterialTheme.colorScheme.error)
                    Text(if (err.contains("not changed")) err else "$err Your text was not changed.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
                }
            } else {
                val shown = if (state.showOriginal) state.original else state.result
                val marks = if (state.action == "fix" && !state.showOriginal && !state.streaming) changedWords(state.original, shown) else emptySet()
                val highlight = SpanStyle(background = MaterialTheme.colorScheme.primaryContainer, color = MaterialTheme.colorScheme.onPrimaryContainer)
                SelectionContainer {
                    Text(
                        buildAnnotatedString {
                            shown.split(' ').forEachIndexed { i, w ->
                                if (i > 0) append(' ')
                                if (i in marks) withStyle(highlight) { append(w) } else append(w)
                            }
                            if (state.streaming) append(" ▍")
                        },
                        style = MaterialTheme.typography.bodyLarge,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
                if (state.truncated) {
                    Text("Cut at 8,000 characters.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
    Spacer(Modifier.size(0.dp))
}
