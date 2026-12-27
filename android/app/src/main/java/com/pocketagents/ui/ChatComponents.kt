package com.pocketagents.ui

import android.content.Context
import android.net.Uri
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.ClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImagePainter
import coil.compose.rememberAsyncImagePainter
import coil.request.ImageRequest
import com.pocketagents.R
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.components.AskCard
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.isReducedMotion
import com.pocketagents.ui.markdown.MarkdownContent
import com.pocketagents.ui.theme.*

/** Translucent blue behind tool-call input/output, readable on light and dark themes. */
private val ToolDetailBlue = Color(0xFF3B82F6)

/** DiceBear avatar badge with procedural glyph fallback when offline or the image fails. */
@Composable
fun AgentAvatarBadge(avatar: AgentAvatar, size: Dp = 32.dp, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val uri = "https://api.dicebear.com/9.x/${avatar.style}/png?seed=${Uri.encode(avatar.seed)}&size=128"
    // Explicit size: the painter is only drawn after Success, so Coil cannot resolve
    // a size from layout and would otherwise wait in Loading forever.
    val request = remember(uri) { ImageRequest.Builder(context).data(uri).size(128).build() }
    val painter = rememberAsyncImagePainter(model = request)
    Box(
        modifier = modifier.size(size).clip(RoundedCornerShape(size * 0.3f)),
        contentAlignment = Alignment.Center,
    ) {
        if (painter.state is AsyncImagePainter.State.Success) {
            Image(painter = painter, modifier = Modifier.fillMaxSize(), contentDescription = null)
        } else {
            ProceduralAvatar(avatar = avatar, size = size)
        }
    }
}

/** New agents start with a character rather than an abstract pattern. */
const val DEFAULT_AVATAR_STYLE = "adventurer"

/** Thumbnail grid of [AVATAR_STYLES] rendered with the agent's current seed. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AvatarStylePicker(seed: String, selected: String, onSelect: (String) -> Unit, modifier: Modifier = Modifier) {
    FlowRow(
        modifier = modifier.fillMaxWidth().semantics { contentDescription = "Avatar style" },
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        AVATAR_STYLES.forEach { (style, label) ->
            val isSelected = selected == style
            Column(
                Modifier.width(72.dp).clip(RoundedCornerShape(12.dp))
                    .then(if (isSelected) Modifier.background(MaterialTheme.colorScheme.secondaryContainer) else Modifier)
                    .clickable(role = androidx.compose.ui.semantics.Role.RadioButton) { onSelect(style) }
                    .semantics(mergeDescendants = true) { this.selected = isSelected; contentDescription = label }
                    .padding(vertical = 8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Box(
                    Modifier.size(52.dp).then(
                        if (isSelected) Modifier.border(2.dp, MaterialTheme.colorScheme.primary, RoundedCornerShape(16.dp)) else Modifier,
                    ).padding(2.dp),
                    contentAlignment = Alignment.Center,
                ) { AgentAvatarBadge(AgentAvatar(seed = seed.ifBlank { "agent" }, style = style), 48.dp) }
                Text(
                    label, style = MaterialTheme.typography.labelMedium, maxLines = 1,
                    color = if (isSelected) MaterialTheme.colorScheme.onSecondaryContainer else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

/** Seeded, symmetric pixel avatar stays recognizable when DiceBear is unavailable. */
@Composable
fun ProceduralAvatar(avatar: AgentAvatar, size: Dp) {
    val hash = remember(avatar.seed, avatar.style) { (avatar.seed + avatar.style).hashCode() }
    val primary = MaterialTheme.colorScheme.primary
    val tertiary = MaterialTheme.colorScheme.tertiary
    Canvas(Modifier.size(size).background(MaterialTheme.colorScheme.surfaceContainerHigh, RoundedCornerShape(size * 0.3f))) {
        val cell = this.size.minDimension / 7f
        for (row in 0 until 5) for (col in 0 until 3) {
            if (((hash ushr (row * 3 + col)) and 1) == 1) {
                val color = if ((hash and 1) == 0) primary else tertiary
                drawRect(color, Offset((col + 1) * cell, (row + 1) * cell), Size(cell, cell))
                drawRect(color, Offset((5 - col) * cell, (row + 1) * cell), Size(cell, cell))
            }
        }
    }
}

/** Procedural glyph badge used as the DiceBear offline/fallback avatar. */
@Composable
fun GlyphBadge(glyph: String, size: Dp) {
    Box(
        modifier = Modifier
            .size(size)
            .background(MaterialTheme.colorScheme.surfaceContainerHigh, CircleShape)
            .border(BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant), CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = glyph,
            style = androidx.compose.ui.text.TextStyle(
                fontSize = (size.value / 2).sp,
                color = LocalPaColors.current.ask,
            ),
        )
    }
}

@Composable
fun Led(color: Color, modifier: Modifier = Modifier) {
    Surface(
        modifier = modifier.size(8.dp),
        color = color,
        shape = CircleShape,
    ) {}
}

/** Date divider pill per prototype screen 03 (.day). */
@Composable
fun DateDivider(text: String, modifier: Modifier = Modifier) {
    Box(
        modifier = modifier.fillMaxWidth().padding(vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = RoundedCornerShape(9999.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Text(
                text = text,
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
            )
        }
    }
}

/**
 * Saved compaction boundary: messages above it reach the model as one stored summary.
 * Every message stays visible; this only marks where the summary ends.
 */
@Composable
fun SummaryDivider(modifier: Modifier = Modifier) {
    val label = "Earlier messages summarized"
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp)
            .semantics(mergeDescendants = true) { contentDescription = label },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        HorizontalDivider(modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.outlineVariant)
        Icon(
            painter = painterResource(com.pocketagents.R.drawable.ms_compress),
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(PaIconSize.Meta),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        HorizontalDivider(modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.outlineVariant)
    }
}

// ==== Message Blocks ====

fun copyCode(block: com.pocketagents.ui.blocks.Block, clipboard: ClipboardManager) {
    if (block is com.pocketagents.ui.blocks.Block.Code) {
        clipboard.setText(androidx.compose.ui.text.AnnotatedString(block.code))
    }
}

/**
 * Activity row (design §4.3, prototype `act`): tool icon, a plain sentence and a
 * muted result. It is the in-conversation audit trail, so write/destructive
 * calls are never hidden — tapping expands the recorded inputs/outputs.
 */
@Composable
fun ToolActivityRow(call: ToolCall, modifier: Modifier = Modifier, nested: Boolean = false) {
    var expanded by rememberSaveable(call.callId, call.name) { mutableStateOf(false) }
    val hasDetail = !call.argumentsText.isNullOrBlank() || !call.detail.isNullOrBlank()
    val sentence = ActivitySentences.sentence(call)
    val trailing = ActivitySentences.trailing(call)
    val statusWord = when (call.status) {
        ToolStatus.DONE -> "done"
        ToolStatus.RUNNING -> "running"
        ToolStatus.ERROR -> "failed"
    }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = if (nested) Color.Transparent else MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column {
            ActivityLine(
                iconRes = when (call.status) {
                    ToolStatus.RUNNING -> R.drawable.ms_progress_activity
                    ToolStatus.ERROR -> R.drawable.ms_error
                    ToolStatus.DONE -> ActivitySentences.iconFor(call)
                },
                iconTint = if (call.status == ToolStatus.ERROR) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                sentence = sentence,
                trailing = trailing,
                expandable = hasDetail && call.status != ToolStatus.RUNNING,
                expanded = expanded,
                onToggle = { expanded = !expanded },
                accessibleLabel = "$sentence, $statusWord",
            )
            if (expanded && hasDetail) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
                ) {
                    Text(
                        text = call.name,
                        style = TextStyle(fontFamily = RobotoMonoFamily, fontSize = PaType.labelSmall.fontSize),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    call.argumentsText?.takeIf { it.isNotBlank() }?.let { args ->
                        ToolDetailSection(label = "INPUT", body = args)
                    }
                    call.detail?.takeIf { it.isNotBlank() }?.let { output ->
                        ToolDetailSection(label = "OUTPUT", body = output)
                    }
                }
            }
        }
    }
}

/** Shared `act` line: icon + sentence (weighted, wraps to 2 lines) + muted trailing text. */
@Composable
private fun ActivityLine(
    iconRes: Int,
    iconTint: Color,
    sentence: String,
    trailing: String?,
    expandable: Boolean,
    expanded: Boolean,
    onToggle: () -> Unit,
    accessibleLabel: String,
) {
    val reducedMotion = isReducedMotion()
    val chevronRotation by animateFloatAsState(
        targetValue = if (expanded) 90f else 0f,
        animationSpec = tween(durationMillis = if (reducedMotion) 0 else 160),
        label = "activity-chevron",
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .then(if (expandable) Modifier.clickable(onClick = onToggle) else Modifier)
            .padding(horizontal = 12.dp, vertical = 6.dp)
            .semantics(mergeDescendants = true) {
                contentDescription = accessibleLabel + (trailing?.let { ", $it" } ?: "")
                if (expandable) {
                    stateDescription = if (expanded) "expanded" else "collapsed"
                    role = Role.Button
                }
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(painter = painterResource(iconRes), contentDescription = null, tint = iconTint, modifier = Modifier.size(PaIconSize.Inline))
        Text(
            text = sentence,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        trailing?.let { text ->
            Text(
                text = text,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 112.dp),
            )
        }
        if (expandable) {
            Icon(
                painter = painterResource(R.drawable.ms_chevron_right),
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(PaIconSize.Meta).graphicsLayer { rotationZ = chevronRotation },
            )
        }
    }
}

/** "Browsed <domain>" · "N steps"; expanding lists each step (design §4.3). */
@Composable
fun BrowsingGroupRow(group: ActivityItem.BrowsingGroup, modifier: Modifier = Modifier) {
    var expanded by rememberSaveable(group.key) { mutableStateOf(false) }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column {
            ActivityLine(
                iconRes = when {
                    group.running -> R.drawable.ms_progress_activity
                    group.failed -> R.drawable.ms_error
                    else -> R.drawable.ms_language
                },
                iconTint = if (group.failed && !group.running) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                sentence = group.sentence,
                trailing = group.stepsLabel,
                expandable = true,
                expanded = expanded,
                onToggle = { expanded = !expanded },
                accessibleLabel = group.sentence,
            )
            if (expanded) {
                Column(Modifier.fillMaxWidth().padding(start = 16.dp, bottom = 4.dp)) {
                    group.steps.forEach { step ->
                        key(step.callId ?: step.hashCode()) { ToolActivityRow(call = step, nested = true) }
                    }
                }
            }
        }
    }
}

/** Mono audit body inside an expanded tool chip. */
@Composable
private fun ToolDetailSection(label: String, body: String) {
    Column(modifier = Modifier.padding(top = 6.dp)) {
        Text(
            text = label,
            style = TextStyle(
                fontFamily = RobotoMonoFamily,
                fontSize = PaType.labelSmall.fontSize,
                fontWeight = FontWeight.Medium,
            ),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        // Semi-transparent tint of the theme's bluish tertiary colour: reads as "tool data" in light and
        // dark themes without the heavy black block.
        Surface(
            color = ToolDetailBlue.copy(alpha = 0.10f),
            shape = RoundedCornerShape(6.dp),
            border = androidx.compose.foundation.BorderStroke(1.dp, ToolDetailBlue.copy(alpha = 0.30f)),
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
        ) {
            Text(
                text = body,
                style = TextStyle(
                    fontFamily = JetBrainsMonoFamily,
                    fontSize = PaType.labelSmall.fontSize,
                    lineHeight = 18.sp,
                ),
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            )
        }
    }
}

@Composable
fun ToolChip(call: ToolCall) {
    ToolActivityRow(call = call)
}

/** User message bubble matching prototype .umsg. */
@Composable
fun UserMessage(message: ChatMessage, clipboard: ClipboardManager, modifier: Modifier = Modifier) {
    UserMessageBubble(message = message, modifier = modifier)
}

/** User message bubble with primaryContainer background. */
@Composable
fun UserMessageBubble(message: ChatMessage, modifier: Modifier = Modifier) {
    val files = message.blocks.filterIsInstance<com.pocketagents.ui.blocks.Block.FileChip>()
    Column(
        modifier = modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        com.pocketagents.ui.attach.MessageFileChips(files)
        // A message that is only files has no bubble.
        if (message.text.isNotBlank() || files.isEmpty()) Surface(
            shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp, bottomEnd = 4.dp, bottomStart = 20.dp),
            color = MaterialTheme.colorScheme.primaryContainer,
            contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
            modifier = Modifier.widthIn(max = 300.dp),
        ) {
            Text(
                text = message.text,
                style = MaterialTheme.typography.bodyLarge.copy(fontSize = PaType.bodyLarge.fontSize, lineHeight = 22.sp),
                color = MaterialTheme.colorScheme.onPrimaryContainer,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
            )
        }
    }
}

/** Agent message block without bubble background matching prototype .amsg. */
@Composable
fun AgentMessage(
    message: ChatMessage,
    streaming: Boolean,
    avatar: AgentAvatar,
    clipboard: ClipboardManager,
    modifier: Modifier = Modifier,
) {
    AgentMessageBlock(
        message = message,
        streaming = streaming,
        avatar = avatar,
        clipboard = clipboard,
        modifier = modifier,
    )
}

/** Agent message block with small avatar and name line. */
@Composable
fun AgentMessageBlock(
    message: ChatMessage,
    streaming: Boolean,
    avatar: AgentAvatar,
    clipboard: ClipboardManager,
    modifier: Modifier = Modifier,
    onOpenBrowser: ((com.pocketagents.ui.blocks.Block.Browser) -> Unit)? = null,
    paused: PausedTurn? = null,
    onContinue: () -> Unit = {},
    onStopHere: () -> Unit = {},
) {
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Meta: 24dp avatar, agent name, optional timestamp
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            AgentAvatarBadge(avatar = avatar, size = 24.dp)
            Text(
                text = "${message.agent}${if (message.timestamp.isNotBlank()) ", ${message.timestamp}" else ""}",
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        // Order: what the agent did (activity, browser cards), then what it found (answer).
        if (message.toolCalls.isNotEmpty()) {
            TurnActivityCard(message = message, working = streaming)
        }
        val (browserBlocks, contentBlocks) = message.blocks.partition { it is com.pocketagents.ui.blocks.Block.Browser }
        browserBlocks.forEach { block ->
            com.pocketagents.ui.blocks.BlockRenderer(block = block, onCopy = {}, onOpenBrowser = onOpenBrowser)
        }

        // Message Body rendered via MarkdownContent (15sp / 23sp line height)
        if (message.text.isNotBlank()) {
            MarkdownContent(
                source = message.text,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        // §6.4.1: no streaming cursor. Typing dots only while the message has
        // neither text nor activity yet; activity rows speak for themselves.
        if (streaming && showTypingDots(message)) {
            TypingDots()
        }

        // Answer blocks (code, table, math, artifacts)
        contentBlocks.forEach { block ->
            com.pocketagents.ui.blocks.BlockRenderer(
                block = block,
                onCopy = { copyCode(block, clipboard) },
                onOpenBrowser = onOpenBrowser,
            )
        }

        paused?.let { turn ->
            PausedTurnFooter(turn = turn, onContinue = onContinue, onStopHere = onStopHere)
        }
    }
}

/**
 * All of a turn's tool steps folded into one row above the answer (like Claude and ChatGPT):
 * while working it shows the current step with a shimmer, once done a short summary such as
 * "Read 4 files, searched the web". Tap to see every step and its input/output.
 */
@Composable
fun TurnActivityCard(message: ChatMessage, working: Boolean, modifier: Modifier = Modifier) {
    val calls = message.toolCalls
    var expanded by rememberSaveable(message.id) { mutableStateOf(false) }
    val running = calls.lastOrNull { it.status == ToolStatus.RUNNING }?.takeIf { working }
    val failed = calls.count { it.status == ToolStatus.ERROR }
    val label = running?.let { ActivitySentences.sentence(it) } ?: remember(calls) { TurnSummary.of(calls) }
    val steps = if (calls.size == 1) "1 step" else "${calls.size} steps"
    val activity = remember(calls) { ActivityGrouping.group(calls) }
    val chevron by androidx.compose.animation.core.animateFloatAsState(if (expanded) 90f else 0f, label = "activity-chevron")
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 44.dp)
                    .clickable(role = Role.Button, onClickLabel = if (expanded) "Hide steps" else "Show steps") { expanded = !expanded }
                    .padding(horizontal = 12.dp)
                    .semantics(mergeDescendants = true) {
                        contentDescription = "$label, $steps" + (if (failed > 0) ", $failed failed" else "")
                        if (running != null) liveRegion = LiveRegionMode.Polite
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                when {
                    running != null -> CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                    failed > 0 -> Icon(painterResource(R.drawable.ms_error), null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(PaIconSize.Inline))
                    else -> Icon(painterResource(R.drawable.ms_check_circle), null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(PaIconSize.Inline))
                }
                if (running != null) {
                    ShimmerText(label, Modifier.weight(1f))
                } else {
                    Text(label, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                }
                Text(
                    if (failed > 0) "$failed failed · $steps" else steps,
                    style = MaterialTheme.typography.labelMedium,
                    color = if (failed > 0) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                )
                Icon(painterResource(R.drawable.ms_chevron_right), null, tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(PaIconSize.Inline).graphicsLayer { rotationZ = chevron })
            }
            androidx.compose.animation.AnimatedVisibility(visible = expanded) {
                Column(Modifier.fillMaxWidth().padding(start = 16.dp, bottom = 6.dp)) {
                    activity.forEach { item ->
                        key(item.key) {
                            when (item) {
                                is ActivityItem.Single -> ToolActivityRow(call = item.call, nested = true)
                                is ActivityItem.BrowsingGroup -> BrowsingGroupRow(group = item)
                            }
                        }
                    }
                }
            }
        }
    }
}

/** Status text with a soft moving highlight; plain text when the user prefers reduced motion. */
@Composable
fun ShimmerText(text: String, modifier: Modifier = Modifier) {
    val base = MaterialTheme.colorScheme.onSurfaceVariant
    val style = MaterialTheme.typography.bodyMedium
    if (isReducedMotion()) {
        Text(text, style = style, color = base, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = modifier)
        return
    }
    val highlight = MaterialTheme.colorScheme.onSurface
    val shift by rememberInfiniteTransition(label = "shimmer").animateFloat(
        initialValue = -300f, targetValue = 900f,
        animationSpec = infiniteRepeatable(tween(1600, easing = androidx.compose.animation.core.LinearEasing)),
        label = "shimmer-x",
    )
    val brush = androidx.compose.ui.graphics.Brush.linearGradient(
        colors = listOf(base, highlight, base),
        start = androidx.compose.ui.geometry.Offset(shift, 0f),
        end = androidx.compose.ui.geometry.Offset(shift + 300f, 0f),
    )
    Text(text, style = style.copy(brush = brush), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = modifier)
}

/** True while an agent message has nothing to show yet (no text, activity or blocks). */
fun showTypingDots(message: ChatMessage): Boolean =
    message.text.isBlank() && message.toolCalls.isEmpty() && message.blocks.isEmpty()

/** Three restrained dots that fade in sequence (no bounce); static with reduced motion. */
@Composable
fun TypingDots(modifier: Modifier = Modifier) {
    val reduced = isReducedMotion()
    val transition = rememberInfiniteTransition(label = "typing-dots")
    val phase = if (reduced) 0f else {
        val p by transition.animateFloat(0f, 3f, infiniteRepeatable(tween(1200)), label = "typing-dots-phase")
        p
    }
    val color = MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        modifier = modifier.heightIn(min = 24.dp).semantics { contentDescription = "Typing" },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        repeat(3) { index ->
            val active = !reduced && phase.toInt() == index
            Box(Modifier.size(6.dp).graphicsLayer { alpha = if (reduced) 0.6f else if (active) 1f else 0.3f }
                .background(color, CircleShape))
        }
    }
}

/** Footer under a paused turn: "Paused — <reason>" with Continue / Stop here (design §4.3). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PausedTurnFooter(
    turn: PausedTurn,
    onContinue: () -> Unit,
    onStopHere: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceContainer,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(start = 12.dp, end = 4.dp, top = 10.dp, bottom = 4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.padding(end = 8.dp).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }) {
                Icon(painterResource(R.drawable.ms_info), contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(PaIconSize.Inline))
                Text(turn.copy, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.weight(1f))
            }
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            ) {
                PaButton(label = "Stop here", onClick = onStopHere, kind = PaButtonKind.TEXT)
                PaButton(label = "Continue", onClick = onContinue, kind = PaButtonKind.TONAL)
            }
        }
    }
}

// ==== Approval Card (Orange "Needs You") ====

fun isDestructiveApproval(request: ApprovalRequest): Boolean =
    request.kind.equals("destructive", ignoreCase = true) ||
        listOf("riskTier", "risk_tier", "risk").any {
            request.payload.optString(it).equals("destructive", ignoreCase = true)
        }

/** Inline ask card in Chat using R2 AskCard and R4 actions. */
@Composable
fun ChatInlineAskCard(
    request: ApprovalRequest,
    onApprove: () -> Unit,
    onDecline: () -> Unit,
    modifier: Modifier = Modifier,
    onApproveWith: ((List<String>) -> Unit)? = null,
) {
    val isDestructive = isDestructiveApproval(request)
    var armed by remember(request.approvalId) { mutableStateOf(false) }
    // R6 tool request: every requested tool starts ticked; the owner unticks what to refuse.
    val choices = remember(request.approvalId) {
        com.pocketagents.approvals.AskCopy.describe(request.kind, request.toolName, request.summary, request.payload, request.agentName, request.prompt).choices
    }
    var ticked by remember(request.approvalId) { mutableStateOf(choices.map { it.id }.toSet()) }

    AskCard(
        request = request,
        modifier = modifier,
        selected = ticked,
        onToggleChoice = if (choices.isNotEmpty()) { id -> ticked = if (id in ticked) ticked - id else ticked + id } else null,
        actions = {
            PaButton(
                label = "Decline",
                onClick = onDecline,
                kind = PaButtonKind.TEXT,
            )
            Spacer(modifier = Modifier.width(8.dp))
            if (isDestructive) {
                if (armed) {
                    PaButton(
                        label = "Confirm delete",
                        onClick = onApprove,
                        kind = PaButtonKind.DANGER,
                        leadingIcon = {
                            Icon(
                                painter = painterResource(R.drawable.ms_delete),
                                contentDescription = null,
                                modifier = Modifier.size(PaIconSize.Meta).padding(end = 4.dp),
                            )
                        },
                    )
                } else {
                    PaButton(
                        label = "Approve",
                        onClick = { armed = true },
                        kind = PaButtonKind.DANGER_OUTLINED,
                    )
                }
            } else if (choices.isNotEmpty()) {
                val n = ticked.size
                PaButton(
                    label = when (n) { 0 -> "Nothing ticked"; 1 -> "Give 1 tool"; else -> "Give $n tools" },
                    onClick = { onApproveWith?.invoke(choices.map { it.id }.filter { it in ticked }) ?: onApprove() },
                    kind = PaButtonKind.FILLED,
                    enabled = n > 0,
                )
            } else {
                PaButton(
                    label = if (request.kind == "setup_mcp_add") "Add server" else "Approve",
                    onClick = onApprove,
                    kind = PaButtonKind.FILLED,
                )
            }
        },
    )
}

@Composable
fun ApprovalCard(
    request: ApprovalRequest,
    onApprove: () -> Unit,
    onReject: () -> Unit,
    modifier: Modifier = Modifier,
) {
    ChatInlineAskCard(
        request = request,
        onApprove = onApprove,
        onDecline = onReject,
        modifier = modifier,
    )
}

/**
 * Working line (design §4.3, prototype .typing): "<Agent> is working · <step>",
 * a step counter and Stop while a turn runs; "Waiting for your approval" while
 * the runtime blocks on the owner. Restrained pulse; honours reduced motion.
 */
@Composable
fun AgentTypingIndicator(
    agentName: String,
    modifier: Modifier = Modifier,
    reducedMotion: Boolean? = null,
    line: WorkingLine? = null,
    onStop: (() -> Unit)? = null,
    stopRequested: Boolean = false,
) {
    val text = line?.text(agentName) ?: "$agentName is working"
    val steps = line?.stepsLabel
    Row(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.weight(1f).semantics(mergeDescendants = true) {
                contentDescription = text + (steps?.let { ", $it" } ?: "")
                liveRegion = LiveRegionMode.Polite
            },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (line?.waitingForOwner == true) {
                Icon(painterResource(R.drawable.ms_progress_activity), contentDescription = null,
                    tint = LocalPaColors.current.ask, modifier = Modifier.size(PaIconSize.Inline))
            } else {
                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
            }
            Column(Modifier.weight(1f)) {
                Text(
                    text = text,
                    style = MaterialTheme.typography.bodyMedium,
                    color = if (line?.waitingForOwner == true) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                steps?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                }
            }
        }
        if (onStop != null) {
            PaButton(
                label = if (stopRequested) "Stopping" else "Stop",
                onClick = onStop,
                kind = PaButtonKind.OUTLINED,
                enabled = !stopRequested,
            )
        }
    }
}
