package com.pocketagents.ui

import androidx.compose.foundation.gestures.scrollBy
import com.pocketagents.ui.theme.PaIconSize

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.layout.offset
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.*
import androidx.compose.ui.platform.ClipboardManager
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.foundation.combinedClickable
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.R
import com.pocketagents.ui.attach.AttachFormat
import com.pocketagents.ui.attach.AttachSheet
import com.pocketagents.ui.attach.AttachUiState
import com.pocketagents.ui.attach.ComposerAttachmentRow
import com.pocketagents.ui.attach.MentionSuggestions
import com.pocketagents.ui.attach.ProjectFileSheet
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.theme.LocalPaColors
import kotlinx.coroutines.launch

// Model definitions needed for compatibility
data class ProjectItem(
    val id: String,
    val name: String,
    val type: String,
    val workspaceDir: String = "",
    val createdAt: Long = 0,
)

typealias ProjectType = String
val PROJECT_TYPE_GIT_REPO: ProjectType = "git_repo"
val PROJECT_TYPE_SINGLE_FILE: ProjectType = "single_file"
val PROJECT_TYPE_NOTES_ONLY: ProjectType = "notes_only"

fun projectTypeBadge(type: ProjectType): String = when (type) {
    PROJECT_TYPE_GIT_REPO -> "[GIT]"
    PROJECT_TYPE_SINGLE_FILE -> "[FILE]"
    PROJECT_TYPE_NOTES_ONLY -> "[NOTES]"
    else -> "[?]"
}

data class SessionItem(
    val id: String,
    val agentId: String,
    val title: String,
    val startedAt: Long,
    val lastMessageAt: Long,
    val lastMessage: String = "",
)

data class ChatUiState(
    val messages: List<ChatMessage> = emptyList(),
    val currentAgent: String = "Lead Gen",
    val draft: String = "",
    val isStreaming: Boolean = false,
    val isAwaitingResponse: Boolean = false,
    val responseError: String? = null,
    val pendingApproval: ApprovalRequest? = null,
    val pendingApprovals: List<ApprovalRequest> = emptyList(),
    val lifecycle: String = "",
    /** True between the bridge `ready` and the next disconnect; drives the app-wide connection banner. */
    val bridgeConnected: Boolean = false,
    /** Consecutive failed (re)connect attempts since the last `ready`. */
    val connectFailures: Int = 0,
    val activeProjectId: String = "",
    val projects: List<ProjectItem> = emptyList(),
    val agents: List<AgentItem> = emptyList(),
    val sessions: List<SessionItem> = emptyList(),
    val sessionId: String = "",
    val isProjectSheetOpen: Boolean = false,
    val drafts: Map<String, String> = emptyMap(),
    val selectedAgentId: String = "agent-lead-gen",
    val starredAgentIds: Set<String> = emptySet(),
    val pendingApprovalAgentId: String? = null,
    val pendingApprovalSessionId: String? = null,
    val nextWakeAt: Long? = null,
    val spendUsd: Double? = null,
    val wakeTimes: List<Long> = emptyList(),
    val healthSnapshot: HealthSnapshot? = null,
    val statusSlip: String? = null,
    val statusSlipId: Long = 0,
    val chatStatus: String? = null,
    val isCreatingSession: Boolean = false,
    val createdSessionVersion: Long = 0,
    val canRetry: Boolean = false,
    /** A turn the runtime paused; renders the Continue / Stop here footer. */
    val pausedTurn: PausedTurn? = null,
    /** The chat whose last turn the owner stopped: it shows "Stopped" with Retry until the next send. */
    val stoppedSessionId: String? = null,
    /** Stop was sent for the running turn; cleared by chat.done. */
    val stopRequested: Boolean = false,
    /** A `chat.compact` is in flight for this thread. */
    val isCompacting: Boolean = false,
    /** Agents with a chat turn running, as far as this app sees (R5 status: Working). */
    val workingAgentIds: List<String> = emptyList(),
    /** The active project's chat list arrived at least once (first run waits for it). */
    val sessionsLoaded: Boolean = false,
    /** Latest scheduled-run results for Home (runtime `schedule.runs`). */
    val recentRuns: List<com.pocketagents.ui.home.RunResult> = emptyList(),
    /** Composer + › For this message: "@fast" / "@reasoning", or null for the agent's own model. */
    val messageModel: String? = null,
    /** Composer + › Use a skill: an enabled skill's name, followed for the next message only. */
    val messageSkill: String? = null,
    /** Enabled skills for the + sheet (name to description), from `skills.list`. */
    val skillOptions: List<Pair<String, String>> = emptyList(),
)

data class ChatMessage(
    val id: String,
    val sender: Sender,
    val text: String,
    val timestamp: String,
    val agent: String = "Lead Gen",
    val toolCalls: List<ToolCall> = emptyList(),
    val blocks: List<com.pocketagents.ui.blocks.Block> = emptyList(),
    val createdAt: Long = 0,
    /** First message the model still sees verbatim after a saved compaction; the divider sits above it. */
    val summarizedBefore: Boolean = false,
)

enum class Sender { USER, AGENT }

data class ToolCall(
    val name: String,
    val status: ToolStatus,
    val duration: String? = null,
    val result: String? = null,
    val callId: String? = null,
    val detail: String? = null,
    val argumentsText: String? = null,
    val serverName: String? = null,
    val browser: BrowserRef? = null,
)

enum class ToolStatus { DONE, RUNNING, ERROR }

data class AgentAvatar(
    val seed: String,
    val style: String = "bottts-neutral",
    val glyph: String = "🤖",
)

val AGENT_AVATARS = mapOf(
    "agent-lead-gen" to AgentAvatar(seed = "lead-gen", style = "bottts-neutral", glyph = "⚡"),
    "agent-research" to AgentAvatar(seed = "research-scout", style = "shapes", glyph = "◈"),
    "agent-reviewer" to AgentAvatar(seed = "adversarial-reviewer", style = "pixel-art", glyph = "⬡"),
    "agent-cli" to AgentAvatar(seed = "cli-agent", style = "identicon", glyph = "⚙"),
)

fun avatarFor(agentId: String): AgentAvatar = AGENT_AVATARS[agentId] ?: AgentAvatar(seed = agentId)

fun avatarFor(agent: AgentItem): AgentAvatar {
    val fallback = avatarFor(agent.id)
    val config = runCatching { org.json.JSONObject(agent.configJson) }.getOrNull() ?: return fallback
    return fallback.copy(
        seed = config.optString("avatarSeed").takeIf { it.isNotBlank() } ?: fallback.seed,
        style = config.optString("avatarStyle").takeIf { it in AVAILABLE_STYLES } ?: fallback.style,
    )
}

/**
 * Scroll to the true bottom: the last item's end, not its start. One agent turn (tool cards plus
 * the answer) can be taller than the screen, and scrolling to its start hid the answer.
 */
internal suspend fun androidx.compose.foundation.lazy.LazyListState.scrollToEnd(itemCount: Int) {
    scrollToItem(itemCount - 1)
    scrollBy(1_000_000f) // consumes only what is left, so it stops at the end
}

val STARTER_CHIPS = listOf(
    StarterChip("What can you do?", "What can you help me with, and which tools do you have?", R.drawable.ms_info),
    StarterChip("Look something up", "Search the web for ", R.drawable.ms_travel_explore),
    StarterChip("Search memory", "Search memory for ", R.drawable.ms_search),
)

data class StarterChip(val label: String, val description: String, val iconRes: Int)

/** An agent row with nothing to show: no text, no activity and no cards. */
fun isEmptyAnswer(message: ChatMessage): Boolean =
    message.sender == Sender.AGENT && message.text.isBlank() && message.toolCalls.isEmpty() && message.blocks.isEmpty()

/** The thread ends with the owner's message and no answer (ignoring empty answer rows). */
fun endsUnanswered(messages: List<ChatMessage>): Boolean =
    messages.lastOrNull { !isEmptyAnswer(it) }?.sender == Sender.USER

/** Said under an owner message that got no answer, or under an answer the owner stopped, with a way to ask again. */
@Composable
fun UnansweredMarker(stopped: Boolean, onRetry: () -> Unit, answered: Boolean = false) {
    Row(
        modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            painter = painterResource(if (stopped) R.drawable.ms_stop else R.drawable.ms_info),
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(PaIconSize.Meta),
        )
        Text(
            text = when {
                stopped && answered -> "Stopped"
                stopped -> "Stopped · no answer"
                else -> "Interrupted · no answer"
            },
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f),
        )
        // A stopped answer keeps its own Retry icon below the text.
        if (!answered) TextButton(onClick = onRetry) { Text("Retry", style = MaterialTheme.typography.labelMedium) }
    }
}

fun chatDayKey(createdAt: Long): String = if (createdAt > 0) {
    java.time.Instant.ofEpochMilli(createdAt).atZone(java.time.ZoneId.systemDefault()).toLocalDate().toString()
} else "unknown"

fun chatDateLabel(message: ChatMessage, nowMillis: Long = System.currentTimeMillis()): String {
    if (message.createdAt <= 0) return "Today"
    val zone = java.time.ZoneId.systemDefault()
    val date = java.time.Instant.ofEpochMilli(message.createdAt).atZone(zone).toLocalDate()
    val today = java.time.Instant.ofEpochMilli(nowMillis).atZone(zone).toLocalDate()
    return when (date) {
        today -> "Today"
        today.minusDays(1) -> "Yesterday"
        else -> date.format(java.time.format.DateTimeFormatter.ofPattern("MMM d, yyyy", java.util.Locale.US))
    }
}

/**
 * Chat top app bar matching prototype screen 03 (.chatbar):
 * Back icon button, Agent identity button (avatar, name, status dot + word), overflow button.
 */
@Composable
fun ChatTopBar(
    agentName: String,
    avatar: AgentAvatar,
    statusText: String,
    statusDotColor: androidx.compose.ui.graphics.Color,
    onBack: () -> Unit,
    onIdentityClick: () -> Unit,
    onOverflowClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(64.dp)
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        IconButton(
            onClick = onBack,
            modifier = Modifier.size(48.dp),
        ) {
            Icon(
                painter = painterResource(R.drawable.ms_arrow_back),
                contentDescription = "Back",
                tint = MaterialTheme.colorScheme.onSurface,
            )
        }

        // Agent Identity Button (.who)
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = androidx.compose.ui.graphics.Color.Transparent,
            modifier = Modifier
                .weight(1f)
                .clip(RoundedCornerShape(16.dp))
                .clickable(role = Role.Button, onClickLabel = "Agent settings", onClick = onIdentityClick),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                AgentAvatarBadge(avatar = avatar, size = 40.dp)
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = agentName,
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Led(color = statusDotColor)
                        Text(
                            text = statusText,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        IconButton(
            onClick = onOverflowClick,
            modifier = Modifier.size(48.dp),
        ) {
            Icon(
                painter = painterResource(R.drawable.ms_more_vert),
                contentDescription = stringResource(R.string.pa_conversation_menu),
                tint = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

/**
 * Composer matching prototype screen 03 (.composer): a single 52dp pill while the draft fits on
 * one line; once it wraps, the text takes the full width (up to 6 lines, scrollable) and the
 * attach / send actions move to a toolbar row underneath, like modern chat apps.
 */
@Composable
fun ChatComposerPill(
    draft: String,
    agentName: String,
    onDraftChange: (String) -> Unit,
    onSendMessage: (String) -> Unit,
    onAttachClick: () -> Unit,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    /** Speak a message (Android speech recognition); null hides the mic. */
    onMicClick: (() -> Unit)? = null,
    /** Files are attached and ready, so an empty message can be sent. */
    hasAttachments: Boolean = false,
    /** A file is still being copied into the project. */
    sendBlocked: Boolean = false,
) {
    val canSend = enabled && !sendBlocked && (draft.isNotBlank() || hasAttachments)
    val send = { if (canSend) onSendMessage(draft) }
    // Latched: expanding widens the field, which can re-flow the text to one line; deciding
    // from the current lineCount alone would flip layouts every frame. Collapse only once the
    // draft is clearly shorter than when it first wrapped (or cleared).
    var expandedAt by remember { mutableIntStateOf(-1) }
    if (draft.isEmpty() || (expandedAt >= 0 && !draft.contains('\n') && draft.length < expandedAt - 8)) {
        expandedAt = -1
    }
    if (expandedAt < 0 && draft.contains('\n')) expandedAt = draft.length
    val expanded = expandedAt >= 0

    val attachButton: @Composable () -> Unit = {
        IconButton(onClick = onAttachClick, modifier = Modifier.size(40.dp)) {
            Icon(
                painter = painterResource(R.drawable.ms_add),
                contentDescription = "Attach a file",
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
    val micButton: @Composable () -> Unit = {
        if (onMicClick != null && draft.isBlank()) {
            IconButton(onClick = onMicClick, enabled = enabled, modifier = Modifier.size(40.dp)) {
                Icon(
                    painter = painterResource(R.drawable.ms_mic),
                    contentDescription = "Speak a message",
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
    val sendButton: @Composable () -> Unit = {
        IconButton(
            onClick = send,
            enabled = canSend,
            modifier = Modifier
                .size(40.dp)
                .background(
                    if (canSend) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surfaceContainerHighest,
                    CircleShape,
                ),
        ) {
            Icon(
                painter = painterResource(R.drawable.ms_arrow_upward),
                contentDescription = "Send",
                tint = if (canSend) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(PaIconSize.Button),
            )
        }
    }
    val field: @Composable (Modifier) -> Unit = { fieldModifier ->
        BasicTextField(
            value = draft,
            onValueChange = onDraftChange,
            modifier = fieldModifier
                .semantics { contentDescription = "Message $agentName" }
                .onPreviewKeyEvent { event ->
                    if (event.key == Key.Enter && !event.isShiftPressed) {
                        if (event.type == KeyEventType.KeyDown) send()
                        true
                    } else false
                },
            textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
            cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
            maxLines = 6,
            onTextLayout = { if (it.lineCount > 1 && expandedAt < 0) expandedAt = draft.length },
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
            keyboardActions = KeyboardActions(onSend = { send() }),
            decorationBox = { innerTextField ->
                if (draft.isEmpty()) {
                    Text(
                        text = "Message $agentName",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                innerTextField()
            },
        )
    }

    Surface(
        shape = RoundedCornerShape(if (expanded) 24.dp else 26.dp),
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .animateContentSize(),
    ) {
        // One tree for both states: the text field never leaves its slot, so it keeps focus and
        // IME state while the actions move between the inline row and the toolbar below.
        Column(
            modifier = Modifier.padding(
                start = if (expanded) 16.dp else 6.dp,
                end = 6.dp,
                top = if (expanded) 12.dp else 0.dp,
                bottom = if (expanded) 6.dp else 0.dp,
            ),
        ) {
            Row(
                modifier = Modifier.defaultMinSize(minHeight = if (expanded) 0.dp else 52.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (!expanded) attachButton()
                field(
                    Modifier
                        .weight(1f)
                        .padding(
                            start = if (expanded) 0.dp else 6.dp,
                            end = if (expanded) 10.dp else 6.dp,
                            top = if (expanded) 0.dp else 14.dp,
                            bottom = if (expanded) 0.dp else 14.dp,
                        ),
                )
                if (!expanded) micButton()
                if (!expanded) sendButton()
            }
            if (expanded) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.offset(x = (-10).dp)) { attachButton() }
                    Spacer(Modifier.weight(1f))
                    micButton()
                    sendButton()
                }
            }
        }
    }
}

/**
 * Horizontal suggestion chips matching prototype screen 03 (.suggest).
 */
@Composable
fun ChatSuggestionChips(
    onChipClick: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        STARTER_CHIPS.forEach { chip ->
            AssistChip(
                onClick = { onChipClick(chip.description) },
                label = { Text(chip.label, style = MaterialTheme.typography.labelMedium) },
                leadingIcon = {
                    Icon(
                        painter = painterResource(chip.iconRes),
                        contentDescription = null,
                        modifier = Modifier.size(PaIconSize.Meta),
                    )
                },
                shape = RoundedCornerShape(9999.dp),
                colors = AssistChipDefaults.assistChipColors(
                    containerColor = MaterialTheme.colorScheme.surfaceContainer,
                    labelColor = MaterialTheme.colorScheme.onSurface,
                    leadingIconContentColor = MaterialTheme.colorScheme.primary,
                ),
                border = null,
            )
        }
    }
}

/**
 * Renovated ChatScreen in Material 3 Expressive.
 */
@Composable
fun ChatScreen(
    uiState: ChatUiState = ChatUiState(),
    selectedAgent: String = "agent-lead-gen",
    activeProjectId: String = "",
    projects: List<ProjectItem> = emptyList(),
    isProjectSheetOpen: Boolean = false,
    onSend: (String, String) -> Unit = { _, _ -> },
    onApprove: (String) -> Unit = {},
    /** R6: approve a tool request with the tools the owner left ticked. */
    onApproveWith: (String, List<String>) -> Unit = { id, _ -> onApprove(id) },
    onReject: (String) -> Unit = {},
    onDraftChange: (String) -> Unit = {},
    onOpenAgent: (AgentItem) -> Unit = {},
    onOpenProjectSheet: () -> Unit = {},
    onProjectSelected: (String) -> Unit = {},
    onCreateProject: (String, ProjectType) -> Unit = { _, _ -> },
    onOpenKeySettings: () -> Unit = {},
    onRetry: () -> Unit = {},
    /** Pause all agents is on: a sent message waits. */
    isPaused: Boolean = false,
    onStatusSlipConsumed: (Long) -> Unit = {},
    onBack: () -> Unit = {},
    onSessionSelected: (String) -> Unit = {},
    onSessionActions: (SessionItem) -> Unit = {},
    onCreateSession: () -> Unit = {},
    onCompactChat: () -> Unit = {},
    /** Chat menu "Changes" line; null hides the item (the project is not a git repository). */
    changesLine: String? = null,
    changesEnabled: Boolean = false,
    onOverflowOpened: () -> Unit = {},
    onOpenChanges: () -> Unit = {},
    modifier: Modifier = Modifier,
    isStarred: Boolean = false,
    onToggleStarredAgent: (() -> Unit)? = null,
    reducedMotion: Boolean? = null,
    onOpenBrowser: ((com.pocketagents.ui.blocks.Block.Browser) -> Unit)? = null,
    onStopTurn: (() -> Unit)? = null,
    onContinueTurn: () -> Unit = {},
    onDismissPausedTurn: () -> Unit = {},
    /** Files waiting in the composer and the project's file list (R1b). */
    attachState: AttachUiState = AttachUiState(),
    attachProjectName: String = "this project",
    onPickPhotos: () -> Unit = {},
    onPickFiles: () -> Unit = {},
    onLoadProjectFiles: () -> Unit = {},
    onAttachProjectFile: (String) -> Unit = {},
    onRemoveAttachment: (String) -> Unit = {},
    onSetMessageModel: (String?) -> Unit = {},
    onSetMessageSkill: (String?) -> Unit = {},
    onLoadSkillOptions: () -> Unit = {},
    /** Long-press › Retry on the last answer. */
    onRetryLast: () -> Unit = {},
    onAttachNoticeConsumed: (Long) -> Unit = {},
) {
    val notice = remember { SnackbarHostState() }
    var attachSheetOpen by rememberSaveable { mutableStateOf(false) }
    var modelSheetOpen by rememberSaveable { mutableStateOf(false) }
    var skillSheetOpen by rememberSaveable { mutableStateOf(false) }
    var actionsFor by remember { mutableStateOf<ChatMessage?>(null) }
    val context = androidx.compose.ui.platform.LocalContext.current
    val speech = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val heard = result.data?.getStringArrayListExtra(android.speech.RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()
        if (!heard.isNullOrBlank()) onDraftChange(listOf(uiState.draft.trimEnd(), heard).filter { it.isNotEmpty() }.joinToString(" "))
    }
    val speechIntent = remember {
        android.content.Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL, android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(android.speech.RecognizerIntent.EXTRA_PROMPT, "Speak your message")
    }
    // The mic shows only when the phone has a speech recognizer to hand the audio to.
    val canSpeak = remember { speechIntent.resolveActivity(context.packageManager) != null }
    var projectFileSheetOpen by rememberSaveable { mutableStateOf(false) }
    val mention = AttachFormat.mentionQuery(uiState.draft)
    LaunchedEffect(mention != null, attachState.projectId) {
        if (mention != null && attachState.files == null) onLoadProjectFiles()
    }
    LaunchedEffect(attachState.noticeId) {
        val text = attachState.notice
        if (text != null) {
            onAttachNoticeConsumed(attachState.noticeId)
            notice.showSnackbar(text)
        }
    }
    var lastStatusSlipId by rememberSaveable { mutableLongStateOf(0L) }
    LaunchedEffect(uiState.statusSlipId) {
        if (uiState.statusSlip != null && uiState.statusSlipId != lastStatusSlipId) {
            lastStatusSlipId = uiState.statusSlipId
            onStatusSlipConsumed(uiState.statusSlipId)
            notice.showSnackbar(uiState.statusSlip)
        }
    }
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    val agent = uiState.agents.firstOrNull { it.id == selectedAgent } ?: AgentItem(
        id = selectedAgent,
        name = chatAgentFallbackName(selectedAgent),
        description = "",
        instructions = "",
        configJson = "{}",
        approvalMode = "ask_first",
        enabled = true,
    )
    val request = uiState.pendingApproval?.takeIf {
        (uiState.pendingApprovalAgentId == selectedAgent) &&
            (uiState.pendingApprovalSessionId == null || uiState.pendingApprovalSessionId == uiState.sessionId)
    }

    val listState = rememberLazyListState()
    var followLatest by remember(uiState.sessionId) { mutableStateOf(true) }
    var overflowOpen by rememberSaveable(selectedAgent) { mutableStateOf(false) }
    val awaitingResponse = uiState.isAwaitingResponse && uiState.selectedAgentId == selectedAgent
    // A turn runs from Send until chat.done: waiting for tokens, streaming, a
    // running tool or a blocking approval (design §4.3 working line).
    val turnActive = uiState.selectedAgentId == selectedAgent &&
        (uiState.isAwaitingResponse || uiState.isStreaming || uiState.chatStatus != null)
    val turnMessage = uiState.messages.lastOrNull()?.takeIf { it.sender == Sender.AGENT }
    val workingLine = WorkingLine.from(uiState.chatStatus, request != null, turnMessage)
    val pausedMessageId = uiState.pausedTurn?.let { turn ->
        turn.messageId?.takeIf { id -> uiState.messages.any { it.id == id } }
            ?: uiState.messages.lastOrNull { it.sender == Sender.AGENT }?.id
    }

    val itemCount = uiState.messages.size + (if (request != null) 1 else 0) + (if (turnActive) 1 else 0)

    // Only the owner's own scrolling decides whether the chat follows the latest message; the
    // app's scroll to the end passes through mid-list positions and must not count as scrolling up.
    val autoScroll = remember { java.util.concurrent.atomic.AtomicBoolean(false) }
    suspend fun pinToEnd(count: Int) {
        autoScroll.set(true)
        try { listState.scrollToEnd(count) } finally { autoScroll.set(false) }
    }
    LaunchedEffect(listState, uiState.sessionId) {
        snapshotFlow { listState.isScrollInProgress to listState.canScrollForward }.collect { (scrolling, forward) ->
            if (scrolling && !autoScroll.get()) followLatest = !forward
        }
    }
    LaunchedEffect(uiState.sessionId, uiState.messages.lastOrNull()?.text, itemCount) {
        if (followLatest && itemCount > 0) pinToEnd(itemCount)
    }
    // Reopening a chat scrolled to the end before its rows took their final height (Markdown,
    // activity rows and cards measure in later), leaving the chat mid-history while it still
    // counted as following. While following, keep pinning to the end as the content grows.
    LaunchedEffect(listState, uiState.sessionId) {
        snapshotFlow { listState.canScrollForward }.collect { forward ->
            val count = listState.layoutInfo.totalItemsCount
            if (forward && followLatest && !listState.isScrollInProgress && count > 0) pinToEnd(count)
        }
    }

    // Determine status text & dot color
    val askColor = LocalPaColors.current.ask
    val (statusText, statusColor) = when {
        request != null -> "Needs you" to askColor
        isPaused -> "Paused" to MaterialTheme.colorScheme.outline
        awaitingResponse || uiState.isStreaming || agent.id in uiState.workingAgentIds -> "Working" to MaterialTheme.colorScheme.primary
        uiState.lifecycle.equals("error", ignoreCase = true) -> "Can't reach" to MaterialTheme.colorScheme.error
        // One status (R5): a sleeping runtime is Ready; sending starts it.
        else -> "Ready" to MaterialTheme.colorScheme.outline
    }

    Scaffold(
        modifier = modifier.fillMaxSize(),
        containerColor = MaterialTheme.colorScheme.surface,
        snackbarHost = { SnackbarHost(notice) },
        topBar = {
            ChatTopBar(
                agentName = agent.name,
                avatar = avatarFor(agent),
                statusText = statusText,
                statusDotColor = statusColor,
                onBack = onBack,
                onIdentityClick = { onOpenAgent(agent) },
                onOverflowClick = { overflowOpen = true; onOverflowOpened() },
            )
        },
        bottomBar = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .imePadding(),
            ) {
                // Starters belong to an empty chat, not to every turn of a running one.
                if (uiState.messages.isEmpty() && !uiState.isAwaitingResponse && !uiState.isStreaming) {
                    ChatSuggestionChips(onChipClick = onDraftChange)
                }

                // Paused hint (a sleeping runtime needs none: sending starts it)
                if (isPaused) {
                    Text(
                        text = stringResource(R.string.chat_paused_hint),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 24.dp, vertical = 2.dp),
                    )
                }

                // Error message
                // Full width with the actions below: a provider's reason can run to a few lines.
                // Collapsed to three lines so it never pushes the composer off screen; tap to read all.
                uiState.responseError?.let { error ->
                    var errorExpanded by remember(error) { mutableStateOf(false) }
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 4.dp),
                    ) {
                        Text(
                            text = error,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                            maxLines = if (errorExpanded) Int.MAX_VALUE else 3,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.clickable { errorExpanded = !errorExpanded },
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.End,
                        ) {
                            TextButton(onClick = onRetry, enabled = uiState.canRetry && !awaitingResponse && !uiState.isCreatingSession) {
                                Text("Retry", style = MaterialTheme.typography.labelSmall)
                            }
                            TextButton(onClick = onOpenKeySettings) {
                                Text("Settings", style = MaterialTheme.typography.labelSmall)
                            }
                        }
                    }
                }

                if (mention != null) {
                    MentionSuggestions(
                        query = mention,
                        files = attachState.files,
                        projectName = attachProjectName,
                        onPick = { file ->
                            onAttachProjectFile(file.path)
                            onDraftChange(AttachFormat.stripMention(uiState.draft))
                        },
                    )
                }
                ComposerAttachmentRow(attachState.attachments, onRemove = onRemoveAttachment)
                com.pocketagents.ui.attach.MessageOptionChips(
                    model = uiState.messageModel, skill = uiState.messageSkill,
                    onClearModel = { onSetMessageModel(null) }, onClearSkill = { onSetMessageSkill(null) },
                )

                // Composer pill
                ChatComposerPill(
                    draft = uiState.draft,
                    agentName = agent.name,
                    onDraftChange = onDraftChange,
                    onSendMessage = { text -> onSend(text, selectedAgent) },
                    onAttachClick = { attachSheetOpen = true; onLoadSkillOptions() },
                    onMicClick = if (canSpeak) ({ runCatching { speech.launch(speechIntent) } }) else null,
                    enabled = !uiState.isStreaming && !awaitingResponse && !uiState.isCreatingSession,
                    hasAttachments = attachState.ready.isNotEmpty(),
                    sendBlocked = attachState.copying,
                )
            }
        },
    ) { innerPadding ->
        if (attachSheetOpen) {
            AttachSheet(
                projectName = attachProjectName,
                onPhoto = { attachSheetOpen = false; onPickPhotos() },
                onFile = { attachSheetOpen = false; onPickFiles() },
                onProjectFile = { attachSheetOpen = false; projectFileSheetOpen = true; onLoadProjectFiles() },
                onDismiss = { attachSheetOpen = false },
                modelLine = when (uiState.messageModel) { "@fast" -> "Fast for this message"; "@reasoning" -> "Pro for this message"; else -> "Agent default" },
                skillLine = uiState.messageSkill ?: "Follow one skill for this message",
                onModel = { attachSheetOpen = false; modelSheetOpen = true },
                onSkill = { attachSheetOpen = false; skillSheetOpen = true },
            )
        }
        if (modelSheetOpen) {
            com.pocketagents.ui.attach.MessageModelSheet(
                agentModelLabel = "its own setting",
                current = uiState.messageModel,
                onPick = { onSetMessageModel(it); modelSheetOpen = false },
                onDismiss = { modelSheetOpen = false },
            )
        }
        if (skillSheetOpen) {
            com.pocketagents.ui.attach.MessageSkillSheet(
                skills = uiState.skillOptions,
                current = uiState.messageSkill,
                onPick = { onSetMessageSkill(it); skillSheetOpen = false },
                onDismiss = { skillSheetOpen = false },
            )
        }
        actionsFor?.let { target ->
            val isLastAnswer = target.sender == Sender.AGENT && target.id == uiState.messages.lastOrNull()?.id
            MessageActionsSheet(
                title = if (target.sender == Sender.USER) "Your message" else agent.name,
                canRetry = isLastAnswer && !uiState.isStreaming && !awaitingResponse,
                canEdit = target.sender == Sender.USER,
                onCopy = {
                    clipboard.setText(androidx.compose.ui.text.AnnotatedString(target.text))
                    actionsFor = null
                    scope.launch { notice.showSnackbar("Copied") }
                },
                onRetry = { actionsFor = null; onRetryLast() },
                onEdit = { actionsFor = null; onDraftChange(target.text) },
                onDismiss = { actionsFor = null },
            )
        }
        if (projectFileSheetOpen) {
            ProjectFileSheet(
                projectName = attachProjectName,
                files = attachState.files,
                loading = attachState.filesLoading,
                onPick = { file -> projectFileSheetOpen = false; onAttachProjectFile(file.path) },
                onDismiss = { projectFileSheetOpen = false },
            )
        }
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            LazyColumn(
                state = listState,
                modifier = Modifier
                    .fillMaxSize()
                    .padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
                contentPadding = PaddingValues(top = 8.dp, bottom = 16.dp),
            ) {
                itemsIndexed(uiState.messages, key = { _, message -> message.id }) { index, message ->
                    Column {
                        if (index == 0 || chatDayKey(message.createdAt) != chatDayKey(uiState.messages[index - 1].createdAt)) {
                            DateDivider(chatDateLabel(message))
                        }
                        if (message.summarizedBefore) SummaryDivider()
                        val haptics = androidx.compose.ui.platform.LocalHapticFeedback.current
                        val longPress = Modifier.combinedClickable(
                            interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() },
                            indication = null,
                            onClick = {},
                            onLongClickLabel = "Message actions",
                            onLongClick = {
                                haptics.performHapticFeedback(androidx.compose.ui.hapticfeedback.HapticFeedbackType.LongPress)
                                actionsFor = message
                            },
                        )
                        val emptyAnswer = message.sender == Sender.AGENT && isEmptyAnswer(message) &&
                            !(uiState.isStreaming && index == uiState.messages.lastIndex) && message.id != pausedMessageId
                        when {
                            // A turn killed before any output (force-stop, crash) leaves an empty
                            // answer row: no bare "Assistant, 18:32" header; the unanswered marker says what happened.
                            emptyAnswer -> Unit
                            message.sender == Sender.USER -> UserMessageBubble(message, modifier = longPress)
                            else -> AgentMessageBlock(
                                modifier = longPress,
                                message = message.copy(agent = agent.name),
                                streaming = uiState.isStreaming && index == uiState.messages.lastIndex,
                                avatar = avatarFor(agent),
                                clipboard = clipboard,
                                onOpenBrowser = onOpenBrowser,
                                paused = uiState.pausedTurn?.takeIf { message.id == pausedMessageId && !turnActive },
                                onContinue = onContinueTurn,
                                onStopHere = onDismissPausedTurn,
                            )
                        }
                        // Answer actions: copy every finished answer; retry the last one.
                        val streamingThis = uiState.isStreaming && index == uiState.messages.lastIndex
                        if (message.sender == Sender.AGENT && message.text.isNotBlank() && !streamingThis) {
                            val last = index == uiState.messages.lastIndex
                            Row(Modifier.offset(x = (-12).dp)) {
                                IconButton(onClick = {
                                    clipboard.setText(androidx.compose.ui.text.AnnotatedString(message.text))
                                    scope.launch { notice.showSnackbar("Copied") }
                                }) {
                                    Icon(painterResource(R.drawable.ms_content_copy), contentDescription = "Copy answer",
                                        tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(PaIconSize.Button))
                                }
                                if (last && !awaitingResponse) {
                                    IconButton(onClick = onRetryLast) {
                                        Icon(painterResource(R.drawable.ms_refresh), contentDescription = "Retry",
                                            tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(PaIconSize.Button))
                                    }
                                }
                            }
                        }
                    }
                }

                val stopped = uiState.stoppedSessionId != null && uiState.stoppedSessionId == uiState.sessionId
                val unanswered = endsUnanswered(uiState.messages)
                if (!turnActive && request == null && uiState.responseError == null && agent.id !in uiState.workingAgentIds &&
                    uiState.selectedAgentId == selectedAgent && (unanswered || stopped) && uiState.messages.isNotEmpty()) {
                    item(key = "unanswered-${uiState.sessionId}") {
                        UnansweredMarker(stopped = stopped, answered = !unanswered && uiState.messages.last().text.isNotBlank(), onRetry = onRetryLast)
                    }
                }

                if (turnActive) {
                    item(key = "typing-${uiState.sessionId}") {
                        AgentTypingIndicator(
                            agent.name,
                            reducedMotion = reducedMotion,
                            line = workingLine,
                            onStop = onStopTurn,
                            stopRequested = uiState.stopRequested,
                        )
                    }
                }

                request?.let { pending ->
                    item(key = "approval-${pending.approvalId}") {
                        ChatInlineAskCard(
                            request = pending,
                            onApprove = { onApprove(pending.approvalId) },
                            onApproveWith = { selection -> onApproveWith(pending.approvalId, selection) },
                            onDecline = { onReject(pending.approvalId) },
                        )
                    }
                }
            }

            // Jump to latest floating button
            if (!followLatest && itemCount > 0 && listState.canScrollForward) {
                Surface(
                    shape = RoundedCornerShape(9999.dp),
                    color = MaterialTheme.colorScheme.surfaceContainerHigh,
                    shadowElevation = 2.dp,
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(16.dp)
                        .clickable(role = Role.Button) {
                            followLatest = true
                            scope.launch { listState.scrollToEnd(itemCount) }
                        },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ms_arrow_downward),
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurface,
                            modifier = Modifier.size(PaIconSize.Meta),
                        )
                        Text(
                            text = "Jump to latest",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                    }
                }
            }
        }
    }

    if (overflowOpen) {
        ModalBottomSheet(
            onDismissRequest = { overflowOpen = false },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            containerColor = MaterialTheme.colorScheme.surfaceContainerLowest,
            contentColor = MaterialTheme.colorScheme.onSurface,
            shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        ) {
            ChatOverflowSheet(
                agent = agent,
                sessions = uiState.sessions,
                activeSessionId = uiState.sessionId,
                onClose = { overflowOpen = false },
                onAgentSettingsClick = {
                    overflowOpen = false
                    onOpenAgent(agent)
                },
                onTogglePin = {
                    onToggleStarredAgent?.invoke()
                },
                isPinned = isStarred,
                onSessionSelected = { id ->
                    overflowOpen = false
                    onSessionSelected(id)
                },
                onCreateSession = {
                    overflowOpen = false
                    onCreateSession()
                },
                onSessionActions = { session ->
                    overflowOpen = false
                    onSessionActions(session)
                },
                onCompactChat = {
                    overflowOpen = false
                    onCompactChat()
                },
                changesLine = changesLine,
                changesEnabled = changesEnabled,
                onOpenChanges = {
                    overflowOpen = false
                    onOpenChanges()
                },
                canCompact = uiState.messages.isNotEmpty() && !uiState.isCompacting &&
                    !uiState.isStreaming && !uiState.isAwaitingResponse,
            )
        }
    }
}

/** Long-press on a message: copy, and retry for the last answer or edit for your own message. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MessageActionsSheet(
    title: String,
    canRetry: Boolean,
    canEdit: Boolean,
    onCopy: () -> Unit,
    onRetry: () -> Unit,
    onEdit: () -> Unit,
    onDismiss: () -> Unit,
) {
    com.pocketagents.ui.projects.detail.DetailSheet(onDismiss) {
        com.pocketagents.ui.projects.detail.SheetTitle(title)
        val actions = buildList<Triple<Int, String, () -> Unit>> {
            add(Triple(R.drawable.ms_content_copy, "Copy text", onCopy))
            if (canRetry) add(Triple(R.drawable.ms_refresh, "Retry", onRetry))
            if (canEdit) add(Triple(R.drawable.ms_edit, "Edit and send again", onEdit))
        }
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            actions.forEachIndexed { i, (icon, label, run) ->
                com.pocketagents.ui.projects.detail.SheetAction(icon, label, i, actions.size, run,
                    supporting = when (label) { "Retry" -> "Ask again with your last message"; "Edit and send again" -> "Puts the text back in the composer"; else -> null })
            }
        }
    }
}
