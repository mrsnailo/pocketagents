package com.pocketagents.browser

import android.view.View
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.pocketagents.R
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.isReducedMotion
import com.pocketagents.ui.theme.LocalPaColors
import com.pocketagents.ui.theme.RobotoMonoFamily
import kotlinx.coroutines.launch

/** Control-strip word for a mode (design §6.1). */
fun liveModeWord(mode: String): String = when (mode) {
    "HUMAN" -> "YOU"
    "PAUSED" -> "PAUSED"
    "CLOSED" -> "CLOSED"
    else -> "AGENT"
}

/**
 * Live view chrome around the re-parented task WebView (prototype: "Browser live view"):
 * a browser-style top bar (back, address pill with lock + domain + title that expands to
 * the full URL, page-count control), a page-load bar, the page with no coloured frame,
 * and a bottom mode strip that says who drives and holds Take over / Hand back / Stop.
 * Waiting, starting, closed and gone tasks get an explained empty state with Back to chat.
 *
 * [onShowTabs] is the hook for runtime multi-page support: when the task has more than
 * one page ([LiveTaskState.tabCount]) the count is shown, and is tappable when set.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun BrowserLiveScreen(
    state: LiveTaskState,
    hasPage: Boolean?,
    bridgeConnected: Boolean,
    pageView: View,
    onBack: () -> Unit,
    onTakeOver: () -> Boolean,
    onHandBack: (String) -> Boolean,
    onStop: () -> Boolean,
    onShowTabs: (() -> Unit)? = null,
) {
    // Mode actions report a missing bridge connection themselves (snackbar).
    @Suppress("UNUSED_VARIABLE") val connected = bridgeConnected
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var handBackOpen by remember { mutableStateOf(false) }
    var stopOpen by remember { mutableStateOf(false) }
    val agent = LiveViewPresentation.agentName(state)
    val phase = LiveViewPresentation.phase(state, hasPage)
    fun run(action: () -> Boolean) {
        if (!action()) scope.launch { snackbar.showSnackbar("Not connected to the agent. Try again in a moment.") }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.surface,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = { AddressBar(state = state, phase = phase, onBack = onBack, onShowTabs = onShowTabs) },
        bottomBar = {
            if (phase is LiveViewPhase.Live) {
                ModeStrip(
                    state = state,
                    onTakeOver = { run(onTakeOver) },
                    onHandBack = { handBackOpen = true },
                    onStop = { stopOpen = true },
                )
            }
        },
        modifier = Modifier.fillMaxSize(),
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).imePadding()) {
            // Always composed: the WebView is re-parented once, never reloaded.
            AndroidView(factory = { pageView }, modifier = Modifier.fillMaxSize())
            when (phase) {
                is LiveViewPhase.Live -> when (phase.mode) {
                    "HUMAN" -> Unit
                    // Never blur: the owner has to read the login form / CAPTCHA to decide.
                    "PAUSED" -> TouchGuard(dim = 0.12f)
                    else -> {
                        TouchGuard(dim = 0f)
                        ViewOnlyChip(Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp))
                    }
                }
                else -> LiveViewPresentation.emptyCopy(phase, state)?.let { copy ->
                    EmptyState(phase = phase, copy = copy, onBack = onBack)
                }
            }
        }
    }

    if (handBackOpen) {
        HandBackSheet(
            agent = agent,
            onDismiss = { handBackOpen = false },
            onHandBack = { note ->
                handBackOpen = false
                run { onHandBack(note) }
            },
        )
    }
    if (stopOpen) {
        AlertDialog(
            onDismissRequest = { stopOpen = false },
            title = { Text("Stop this browsing task?") },
            text = { Text("The page closes and $agent is told you stopped it.") },
            confirmButton = {
                TextButton(onClick = { stopOpen = false; run(onStop) }) {
                    Text("Stop task", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = { TextButton(onClick = { stopOpen = false }) { Text("Keep browsing") } },
        )
    }
}

/** Top: back, address pill (lock + domain, title; tap for the full URL), page count, load bar. */
@Composable
private fun AddressBar(state: LiveTaskState, phase: LiveViewPhase, onBack: () -> Unit, onShowTabs: (() -> Unit)?) {
    var expanded by remember { mutableStateOf(false) }
    val url = state.url
    val secure = LiveViewPresentation.isSecure(state)
    val label = LiveViewPresentation.addressLabel(phase, state)
    Surface(color = MaterialTheme.colorScheme.surfaceContainer) {
        Column(Modifier.fillMaxWidth().statusBarsPadding()) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                IconButton(onClick = onBack) {
                    Icon(painterResource(R.drawable.ms_arrow_back), contentDescription = "Back to chat")
                }
                val pill = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp)
                    .clip(CircleShape)
                    .background(MaterialTheme.colorScheme.surfaceContainerHighest)
                    .let { m ->
                        if (url != null) {
                            m.clickable(role = Role.Button, onClickLabel = if (expanded) "Hide full address" else "Show full address") {
                                expanded = !expanded
                            }
                        } else m
                    }
                    .semantics(mergeDescendants = true) {
                        contentDescription = "Address $label" + if (secure) ", secure connection" else ""
                        stateDescription = if (expanded) "Full address shown" else "Domain shown"
                    }
                    .padding(horizontal = 16.dp, vertical = 4.dp)
                Column(pill, verticalArrangement = Arrangement.Center) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (secure) {
                            Icon(painterResource(R.drawable.ms_lock), contentDescription = null,
                                modifier = Modifier.size(PaIconSize.Meta), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Text(label, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    state.title?.takeIf { it.isNotBlank() && url != null }?.let {
                        Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                if (phase is LiveViewPhase.Live) {
                    LiveViewPresentation.tabsLabel(state)?.let { tabsLabel -> TabsButton(state.tabCount, tabsLabel, onShowTabs) }
                }
            }
            if (expanded && url != null) FullUrlRow(url)
            LiveViewPresentation.loadFraction(phase, state)?.let { fraction ->
                LinearProgressIndicator(
                    progress = { fraction },
                    modifier = Modifier.fillMaxWidth().height(3.dp).semantics { contentDescription = "Page loading" },
                )
            } ?: Spacer(Modifier.height(3.dp))
        }
    }
}

@Composable
private fun FullUrlRow(url: String) {
    val clipboard = LocalClipboardManager.current
    Row(
        Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        SelectionContainer(Modifier.weight(1f)) {
            Text(url, style = MaterialTheme.typography.bodySmall.copy(fontFamily = RobotoMonoFamily),
                color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 4, overflow = TextOverflow.Ellipsis)
        }
        IconButton(onClick = { clipboard.setText(AnnotatedString(url)) }) {
            Icon(painterResource(R.drawable.ms_content_copy), contentDescription = "Copy address")
        }
    }
}

/** Page count in a rounded square, like a mobile browser's tab switcher. */
@Composable
private fun TabsButton(count: Int, label: String, onShowTabs: (() -> Unit)?) {
    val box = Modifier.size(48.dp).clip(CircleShape).let { m ->
        if (onShowTabs != null) m.clickable(role = Role.Button, onClickLabel = "Show pages", onClick = onShowTabs) else m
    }.semantics(mergeDescendants = true) { contentDescription = label }
    Box(box, contentAlignment = Alignment.Center) {
        val tint = MaterialTheme.colorScheme.onSurfaceVariant
        Box(
            Modifier.defaultMinSize(minWidth = 22.dp, minHeight = 22.dp).border(2.dp, tint, RoundedCornerShape(6.dp)).padding(horizontal = 4.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(if (count > 99) "99+" else count.toString(), style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Bold), color = tint)
        }
    }
}

/**
 * Bottom, thumb-reach mode strip (Atlas / Operator pattern), one primary action per state:
 * AGENT → Take over · PAUSED → Take over (ask colour, with the reason) · YOU → Hand back.
 */
@Composable
private fun ModeStrip(
    state: LiveTaskState,
    onTakeOver: () -> Unit,
    onHandBack: () -> Unit,
    onStop: () -> Unit,
) {
    val colors = LocalPaColors.current
    val scheme = MaterialTheme.colorScheme
    val (container, content) = when (state.mode) {
        "PAUSED" -> colors.askContainer to colors.onAskContainer
        "HUMAN" -> scheme.primaryContainer to scheme.onPrimaryContainer
        else -> scheme.surfaceContainer to scheme.onSurface
    }
    val (headline, detail) = LiveViewPresentation.strip(state)
    Surface(color = container, contentColor = content, shadowElevation = 3.dp) {
        Column(
            Modifier.fillMaxWidth().navigationBarsPadding().padding(start = 16.dp, end = 12.dp, top = 12.dp, bottom = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.size(20.dp), contentAlignment = Alignment.Center) { ModeIndicator(state.mode) }
                Column(Modifier.weight(1f)) {
                    Text(headline, style = MaterialTheme.typography.titleSmall)
                    detail?.let {
                        Text(it, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis,
                            color = content.copy(alpha = 0.85f))
                    }
                }
            }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PaButton(label = "Stop", onClick = onStop, kind = PaButtonKind.TEXT, height = 48.dp)
                Spacer(Modifier.weight(1f))
                when (state.mode) {
                    "HUMAN" -> PaButton(label = "Hand back", onClick = onHandBack, kind = PaButtonKind.FILLED, height = 48.dp)
                    "PAUSED" -> PaButton(label = "Take over", onClick = onTakeOver, kind = PaButtonKind.ASK, height = 48.dp)
                    else -> PaButton(label = "Take over", onClick = onTakeOver, kind = PaButtonKind.TONAL, height = 48.dp)
                }
            }
        }
    }
}

/** Calm activity spinner while the agent drives (static under reduced motion); an LED otherwise. */
@Composable
private fun ModeIndicator(mode: String) {
    when (mode) {
        "AGENT" -> if (isReducedMotion()) {
            Icon(painterResource(R.drawable.ms_progress_activity), contentDescription = null,
                modifier = Modifier.size(PaIconSize.Button), tint = MaterialTheme.colorScheme.primary)
        } else {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.primary)
        }
        "PAUSED" -> Box(Modifier.size(10.dp).background(LocalPaColors.current.ask, CircleShape))
        else -> Box(Modifier.size(10.dp).background(MaterialTheme.colorScheme.primary, CircleShape))
    }
}

@Composable
private fun ViewOnlyChip(modifier: Modifier) {
    Surface(
        modifier = modifier,
        shape = CircleShape,
        color = MaterialTheme.colorScheme.inverseSurface.copy(alpha = 0.88f),
        contentColor = MaterialTheme.colorScheme.inverseOnSurface,
    ) {
        Text("View only · take over to use the page", style = MaterialTheme.typography.labelMedium,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp))
    }
}

/** Waiting, starting, closed or gone: what happened, and the way back to chat. */
@Composable
private fun EmptyState(phase: LiveViewPhase, copy: LiveEmptyCopy, onBack: () -> Unit) {
    val colors = LocalPaColors.current
    val scheme = MaterialTheme.colorScheme
    val (iconRes, container, content) = when (phase) {
        LiveViewPhase.WaitingApproval -> Triple(R.drawable.ms_shield, colors.askContainer, colors.onAskContainer)
        LiveViewPhase.Starting -> Triple(R.drawable.ms_progress_activity, scheme.secondaryContainer, scheme.onSecondaryContainer)
        LiveViewPhase.PageGone -> Triple(R.drawable.ms_error, scheme.errorContainer, scheme.onErrorContainer)
        is LiveViewPhase.Closed -> Triple(
            when (phase.kind) {
                ClosedKind.FINISHED -> R.drawable.ms_check_circle
                ClosedKind.STOPPED -> R.drawable.ms_stop
                ClosedKind.EXPIRED -> R.drawable.ms_schedule
                ClosedKind.RESTARTED -> R.drawable.ms_autorenew
                ClosedKind.DECLINED -> R.drawable.ms_close
            },
            scheme.secondaryContainer, scheme.onSecondaryContainer,
        )
        is LiveViewPhase.Live -> return
    }
    // Large text scrolls rather than clipping the Back action.
    Surface(Modifier.fillMaxSize(), color = scheme.surface) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 32.dp, vertical = 32.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Box(Modifier.size(72.dp).background(container, RoundedCornerShape(28.dp)), contentAlignment = Alignment.Center) {
                    if (phase == LiveViewPhase.Starting && !isReducedMotion()) {
                        CircularProgressIndicator(Modifier.size(32.dp), strokeWidth = 3.dp, color = content)
                    } else {
                        Icon(painterResource(iconRes), contentDescription = null, tint = content, modifier = Modifier.size(PaIconSize.Hero))
                    }
                }
                Spacer(Modifier.height(20.dp))
                Column(
                    Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(copy.title, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center,
                        modifier = Modifier.semantics { heading() })
                    Spacer(Modifier.height(8.dp))
                    Text(copy.body, style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant,
                        textAlign = TextAlign.Center, modifier = Modifier.widthIn(max = 320.dp))
                }
                Spacer(Modifier.height(24.dp))
                PaButton(label = "Back to chat", onClick = onBack, kind = PaButtonKind.FILLED, height = 48.dp)
            }
        }
    }
}

/** Consumes every touch while the agent drives or waits; [dim] lightly scrims without hiding the page. */
@Composable
private fun TouchGuard(dim: Float) {
    Box(
        Modifier.fillMaxSize()
            .background(Color.Black.copy(alpha = dim))
            .pointerInput(Unit) {
                awaitPointerEventScope {
                    while (true) awaitPointerEvent().changes.forEach { it.consume() }
                }
            },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HandBackSheet(agent: String, onDismiss: () -> Unit, onHandBack: (String) -> Unit) {
    var note by remember { mutableStateOf("") }
    // Fully expanded: a half-height sheet hides the note field's buttons behind the gesture bar.
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheetState, shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 16.dp).padding(bottom = 16.dp).imePadding(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Hand back to $agent", style = MaterialTheme.typography.titleLarge)
            Text("Tell $agent what you did, if it helps. It continues from the current page.",
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            OutlinedTextField(
                value = note,
                onValueChange = { note = it.take(LiveViewFrames.NOTE_MAX) },
                label = { Text("Note (optional)") },
                supportingText = { Text("${note.length}/${LiveViewFrames.NOTE_MAX}") },
                minLines = 2,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                PaButton(label = "Cancel", onClick = onDismiss, kind = PaButtonKind.TEXT, height = 48.dp)
                PaButton(label = "Hand back", onClick = { onHandBack(note) }, kind = PaButtonKind.FILLED, height = 48.dp)
            }
        }
    }
}
