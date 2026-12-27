package com.pocketagents.ui.projects

import androidx.compose.foundation.BorderStroke
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.DropdownMenu
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.PROJECT_TYPE_GIT_REPO
import com.pocketagents.ui.PROJECT_TYPE_NOTES_ONLY
import com.pocketagents.ui.ProjectItem
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.projects.transfer.TransferKind
import com.pocketagents.ui.projects.transfer.TransferProgressCard
import com.pocketagents.ui.projects.transfer.TransferResultCard
import com.pocketagents.ui.projects.transfer.TransferUiState
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.StatusDot

/**
 * Projects (G2): project cards with git state and the Add project sheet. Pushed from
 * Home's project line; Back returns there.
 */
@Composable
fun ProjectsScreen(
    uiState: ProjectsUiState,
    activeProjectId: String,
    onBack: () -> Unit,
    onSwitchProject: (String) -> Unit,
    onOpenProject: (String) -> Unit,
    onOpenAddSheet: () -> Unit,
    onCloseAddSheet: () -> Unit,
    onChooseMode: (AddProjectMode?) -> Unit,
    onSearchGithub: (String) -> Unit,
    onCloneGithub: (owner: String, repo: String, branch: String?) -> Unit,
    onCloneUrl: (url: String, branch: String?, name: String?) -> Unit,
    onCreateProject: (name: String, type: String, initialCommit: Boolean) -> Unit,
    onCancelClone: (String) -> Unit,
    onDeleteLocal: (String) -> Unit,
    onFinishSession: (projectId: String, sessionId: String, action: String) -> Unit,
    onPull: (projectId: String) -> Unit,
    onPreviewPush: (projectId: String) -> Unit,
    onConfirmPush: () -> Unit,
    onDismissPush: () -> Unit,
    onOpenChanges: (projectId: String, sessionId: String?) -> Unit,
    onOpenChangedFile: (ChangedFile) -> Unit,
    onCloseChangedFile: () -> Unit,
    onCloseChanges: () -> Unit,
    onRefresh: () -> Unit,
    onNoticeConsumed: (Long) -> Unit,
    transfer: TransferUiState = TransferUiState(),
    onImportFolder: () -> Unit = {},
    onCancelTransfer: () -> Unit = {},
    onDismissTransferResult: () -> Unit = {},
    onTransferNoticeConsumed: (Long) -> Unit = {},
) {
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(transfer.noticeId) {
        val text = transfer.notice
        if (text != null) {
            onTransferNoticeConsumed(transfer.noticeId)
            snackbar.showSnackbar(text)
        }
    }
    LaunchedEffect(uiState.noticeId) {
        val text = uiState.notice
        if (text != null) {
            onNoticeConsumed(uiState.noticeId)
            snackbar.showSnackbar(text)
        }
    }
    val runningJobs = uiState.cloneJobs.values.filter { it.isRunning }.sortedBy { it.name }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = onBack) {
                    Icon(painterResource(R.drawable.ms_arrow_back), contentDescription = "Back")
                }
                Text(
                    "Projects",
                    style = MaterialTheme.typography.titleLarge,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.weight(1f).semantics { heading() },
                )
                IconButton(onClick = onRefresh) {
                    Icon(painterResource(R.drawable.ms_refresh), contentDescription = "Refresh")
                }
                TextButton(onClick = onOpenAddSheet, modifier = Modifier.heightIn(min = 48.dp)) {
                    Icon(painterResource(R.drawable.ms_add), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
                    Spacer(Modifier.size(6.dp))
                    Text("Add project")
                }
            }
        },
    ) { padding ->
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(padding),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (!uiState.connected && uiState.projects.isEmpty()) {
                item(key = "offline") {
                    Text(
                        "Starting your agents to load projects…",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            val importJob = transfer.job?.takeIf { it.kind == TransferKind.IMPORT_FOLDER }
            val importResult = transfer.result?.takeIf { it.kind == TransferKind.IMPORT_FOLDER }
            if (importJob != null) {
                item(key = "import-job") { TransferProgressCard(importJob, onCancel = onCancelTransfer) }
            } else if (importResult != null) {
                item(key = "import-result") {
                    TransferResultCard(
                        result = importResult,
                        onDismiss = onDismissTransferResult,
                        onOpen = { onDismissTransferResult(); onOpenProject(importResult.projectId) },
                    )
                }
            }
            items(runningJobs, key = { "job-${it.jobId}" }) { job ->
                CloneProgressRow(job = job, onCancel = { onCancelClone(job.jobId) })
            }
            val active = uiState.projects.filter { it.id == activeProjectId }
            val others = uiState.projects.filter { it.id != activeProjectId }
            val ordered = active + others
            items(ordered, key = { "project-${it.id}" }) { project ->
                if (project.id == ordered.firstOrNull()?.id && active.isNotEmpty()) SectionLabel("Active project")
                if (project.id == others.firstOrNull()?.id) SectionLabel(if (active.isEmpty()) "Projects" else "Other projects")
                ProjectCard(
                    project = project,
                    state = uiState.gitStates[project.id],
                    isActive = project.id == activeProjectId,
                    onSwitch = { onSwitchProject(project.id) },
                    onOpen = { onOpenProject(project.id) },
                    onDeleteLocal = { onDeleteLocal(project.id) },
                    onFinishSession = { sessionId, action -> onFinishSession(project.id, sessionId, action) },
                    pulling = project.id in uiState.pulling,
                    pushLoading = project.id in uiState.pushPreviewLoading,
                    finishing = uiState.finishing,
                    onPull = { onPull(project.id) },
                    onPush = { onPreviewPush(project.id) },
                    onChanges = { sessionId -> onOpenChanges(project.id, sessionId) },
                )
            }
        }
    }

    uiState.pushPreview?.let { preview ->
        PushConfirmDialog(preview = preview, pushing = uiState.pushing, onConfirm = onConfirmPush, onDismiss = onDismissPush)
    }
    uiState.changes?.let { changes ->
        ChangesDialog(state = changes, onOpenFile = onOpenChangedFile, onCloseFile = onCloseChangedFile, onClose = onCloseChanges)
    }

    if (uiState.isAddSheetOpen) {
        AddProjectSheet(
            uiState = uiState,
            onDismiss = onCloseAddSheet,
            onChooseMode = onChooseMode,
            onImportFolder = { onCloseAddSheet(); onImportFolder() },
            onSearchGithub = onSearchGithub,
            onCloneGithub = onCloneGithub,
            onCloneUrl = onCloneUrl,
            onCreateProject = onCreateProject,
        )
    }
}

@Composable
private fun CloneProgressRow(job: CloneJob, onCancel: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainer,
        shape = RoundedCornerShape(4.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Cloning ${job.name}", style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    val detail = buildString {
                        append(ProjectsFormat.phaseLabel(job.phase))
                        append(" · ").append(job.overallPercent).append('%')
                        if (job.receivedBytes > 0) append(" · ").append(ProjectsFormat.bytes(job.receivedBytes))
                    }
                    Text(detail, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                TextButton(onClick = onCancel, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") }
            }
            Spacer(Modifier.height(8.dp))
            LinearProgressIndicator(
                progress = { job.overallPercent / 100f },
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Clone progress ${job.overallPercent} percent" },
            )
        }
    }
}

@Composable
private fun ProjectCard(
    project: ProjectItem,
    state: ProjectGitState?,
    isActive: Boolean,
    onSwitch: () -> Unit,
    onOpen: () -> Unit,
    onDeleteLocal: () -> Unit,
    onFinishSession: (sessionId: String, action: String) -> Unit,
    pulling: Boolean,
    pushLoading: Boolean,
    finishing: Set<String>,
    onPull: () -> Unit,
    onPush: () -> Unit,
    onChanges: (sessionId: String?) -> Unit,
) {
    var confirmDelete by remember { mutableStateOf(false) }
    var confirmDiscard by remember { mutableStateOf<SessionWork?>(null) }
    var confirmPublish by remember { mutableStateOf<Pair<SessionWork, String>?>(null) }
    var showSessions by rememberSaveable(project.id) { mutableStateOf(false) }
    var menuOpen by remember { mutableStateOf(false) }
    val repo = project.type == PROJECT_TYPE_GIT_REPO
    val usable = state != null && state.isRepo && !state.localMissing
    val hasRemote = state?.remoteUrl != null
    Surface(
        color = if (isActive) MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.45f) else MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(20.dp),
        border = if (isActive) BorderStroke(1.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.6f)) else null,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(start = 16.dp, end = 8.dp, top = 14.dp, bottom = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
              // The name area opens the project's files and chats (R1b).
              Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.weight(1f).heightIn(min = 48.dp).clip(RoundedCornerShape(12.dp))
                    .clickable(role = Role.Button, onClickLabel = "Open ${project.name}", onClick = onOpen),
              ) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = if (isActive) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surfaceContainerHighest,
                    modifier = Modifier.size(44.dp),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            painterResource(if (repo) R.drawable.ms_folder else R.drawable.ms_description),
                            contentDescription = null,
                            tint = if (isActive) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(PaIconSize.Standard),
                        )
                    }
                }
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(project.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        listOfNotNull(typeLabel(project.type), state?.host ?: if (repo && usable && !hasRemote) "local only" else null).joinToString(" · "),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
                Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
              }
                if (usable) {
                    Box {
                        IconButton(onClick = { menuOpen = true }) {
                            Icon(painterResource(R.drawable.ms_more_vert), contentDescription = "More for ${project.name}")
                        }
                        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                            DropdownMenuItem(
                                text = { Text("Changes") },
                                leadingIcon = { Icon(painterResource(R.drawable.ms_merge), contentDescription = null) },
                                onClick = { menuOpen = false; onChanges(null) },
                            )
                            if (!isActive) {
                                DropdownMenuItem(
                                    text = { Text("Delete local copy", color = MaterialTheme.colorScheme.error) },
                                    leadingIcon = { Icon(painterResource(R.drawable.ms_delete), contentDescription = null, tint = MaterialTheme.colorScheme.error) },
                                    onClick = { menuOpen = false; confirmDelete = true },
                                )
                            }
                        }
                    }
                } else {
                    Spacer(Modifier.width(8.dp))
                }
            }
            if (repo) {
                Spacer(Modifier.height(10.dp))
                if (state == null) {
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(end = 8.dp)) {
                        Text("Reading repository…", style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f))
                        ActiveOrSwitch(isActive, onSwitch)
                    }
                } else {
                    val aheadBehind = ProjectsFormat.aheadBehindDescription(state)
                    val line = buildList {
                        add(ProjectsFormat.summary(state))
                        state.storageBytes?.let { add(ProjectsFormat.bytes(it)) }
                        if (state.upstream != null && state.lastFetchAt == null) add("never fetched")
                    }.joinToString(" · ")
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(end = 8.dp)) {
                        Icon(painterResource(R.drawable.ms_account_tree), contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(PaIconSize.Meta))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            line,
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 2, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f).then(
                                if (aheadBehind != null) Modifier.semantics { contentDescription = line.replace(Regex("↑\\d+ ↓\\d+"), aheadBehind) } else Modifier,
                            ),
                        )
                        ActiveOrSwitch(isActive, onSwitch)
                    }
                    state.error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(top = 4.dp)) }
                    if (state.sessions.isNotEmpty()) {
                        val unmerged = state.unmergedSessions
                        TextButton(onClick = { showSessions = !showSessions }, modifier = Modifier.heightIn(min = 48.dp)) {
                            Text(
                                if (unmerged > 0) "$unmerged session${if (unmerged == 1) "" else "s"} with unmerged work"
                                else "${state.sessions.size} session branch${if (state.sessions.size == 1) "" else "es"}",
                            )
                        }
                        if (showSessions) {
                            state.sessions.forEach { session ->
                                SessionRow(
                                    session = session,
                                    busy = session.sessionId in finishing,
                                    canOpenPr = state.host == "github.com",
                                    onMerge = { onFinishSession(session.sessionId, "merge") },
                                    onPush = { confirmPublish = session to "push" },
                                    onPr = { confirmPublish = session to "pr" },
                                    onChanges = { onChanges(session.sessionId) },
                                    onDiscard = { confirmDiscard = session },
                                )
                            }
                        }
                    }
                    if (usable && hasRemote) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 6.dp, end = 8.dp)) {
                            OutlinedButton(onClick = onPull, enabled = !pulling && !state.detached, modifier = Modifier.heightIn(min = 40.dp)) {
                                Icon(painterResource(R.drawable.ms_download), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
                                Spacer(Modifier.width(6.dp))
                                Text(if (pulling) "Pulling…" else "Pull")
                            }
                            OutlinedButton(onClick = onPush, enabled = !pushLoading && !state.detached && !state.unborn, modifier = Modifier.heightIn(min = 40.dp)) {
                                Icon(painterResource(R.drawable.ms_upload), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
                                Spacer(Modifier.width(6.dp))
                                Text(if (pushLoading) "Checking…" else "Push")
                            }
                        }
                    } else {
                        Spacer(Modifier.height(6.dp))
                    }
                }
            } else {
                Row(Modifier.fillMaxWidth().padding(top = 8.dp, end = 8.dp, bottom = 6.dp), horizontalArrangement = Arrangement.End) {
                    ActiveOrSwitch(isActive, onSwitch)
                }
            }
        }
    }

    if (confirmDelete) {
        val unmerged = state?.unmergedSessions ?: 0
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Delete local copy?") },
            text = {
                Text(
                    "Removes ${project.name}'s files from this phone" +
                        (state?.storageBytes?.let { " (${ProjectsFormat.bytes(it)})" } ?: "") +
                        ". Chats and notes stay. Commits that were never pushed are lost" +
                        (if (unmerged > 0) ", including $unmerged session${if (unmerged == 1) "" else "s"} with unmerged work." else "."),
                )
            },
            confirmButton = {
                PaButton(label = "Delete", onClick = { confirmDelete = false; onDeleteLocal() }, kind = PaButtonKind.DANGER, height = 48.dp)
            },
            dismissButton = { TextButton(onClick = { confirmDelete = false }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") } },
        )
    }
    confirmPublish?.let { (session, action) ->
        PublishSessionDialog(
            session = session,
            action = action,
            onConfirm = { confirmPublish = null; onFinishSession(session.sessionId, action) },
            onDismiss = { confirmPublish = null },
        )
    }
    confirmDiscard?.let { session ->
        AlertDialog(
            onDismissRequest = { confirmDiscard = null },
            title = { Text("Discard session branch?") },
            text = { Text("Deletes ${session.branch}" + (if (session.ahead > 0) " and its ${session.ahead} unmerged commit${if (session.ahead == 1) "" else "s"}." else ".")) },
            confirmButton = {
                PaButton(label = "Discard", onClick = { confirmDiscard = null; onFinishSession(session.sessionId, "discard") }, kind = PaButtonKind.DANGER, height = 48.dp)
            },
            dismissButton = { TextButton(onClick = { confirmDiscard = null }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") } },
        )
    }
}

@Composable
private fun SessionRow(
    session: SessionWork,
    busy: Boolean,
    canOpenPr: Boolean,
    onMerge: () -> Unit,
    onPush: () -> Unit,
    onPr: () -> Unit,
    onChanges: () -> Unit,
    onDiscard: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(start = 8.dp, top = 4.dp, bottom = 4.dp)) {
        Text(session.branch, style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        val detail = buildList {
            add("${session.ahead} commit${if (session.ahead == 1) "" else "s"}")
            if (session.dirty > 0) add("${session.dirty} uncommitted")
            if (!session.live) add("parked")
        }.joinToString(" · ")
        Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            val publishable = !busy && session.dirty == 0 && session.ahead > 0
            TextButton(onClick = onChanges, modifier = Modifier.heightIn(min = 48.dp)) { Text("Changes") }
            TextButton(onClick = onMerge, enabled = !busy && session.dirty == 0, modifier = Modifier.heightIn(min = 48.dp)) { Text("Merge") }
            TextButton(onClick = onPush, enabled = publishable, modifier = Modifier.heightIn(min = 48.dp)) { Text("Push") }
            if (canOpenPr) TextButton(onClick = onPr, enabled = publishable, modifier = Modifier.heightIn(min = 48.dp)) { Text("Push + PR") }
            TextButton(onClick = onDiscard, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp)) { Text("Discard", color = MaterialTheme.colorScheme.error) }
        }
    }
}

@Composable
private fun ActiveOrSwitch(isActive: Boolean, onSwitch: () -> Unit) {
    if (isActive) {
        Surface(shape = RoundedCornerShape(50), color = MaterialTheme.colorScheme.primary) {
            Text("Active", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onPrimary,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp))
        }
    } else {
        PaButton(label = "Switch", onClick = onSwitch, kind = PaButtonKind.TONAL, height = 40.dp)
    }
}

@Composable
private fun SectionLabel(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.labelLarge,
        color = MaterialTheme.colorScheme.primary,
        modifier = Modifier.padding(start = 4.dp, top = 8.dp, bottom = 8.dp).semantics { heading() },
    )
}

internal fun typeLabel(type: String): String = when (type) {
    PROJECT_TYPE_GIT_REPO -> "Git repository"
    PROJECT_TYPE_NOTES_ONLY -> "Notes only"
    else -> "Single file"
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddProjectSheet(
    uiState: ProjectsUiState,
    onDismiss: () -> Unit,
    onChooseMode: (AddProjectMode?) -> Unit,
    onImportFolder: () -> Unit,
    onSearchGithub: (String) -> Unit,
    onCloneGithub: (String, String, String?) -> Unit,
    onCloneUrl: (String, String?, String?) -> Unit,
    onCreateProject: (String, String, Boolean) -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
    ) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().navigationBarsPadding()
                .padding(start = 20.dp, end = 20.dp, bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (uiState.addMode != null) {
                    IconButton(onClick = { onChooseMode(null) }) {
                        Icon(painterResource(R.drawable.ms_arrow_back), contentDescription = "Back to project types")
                    }
                }
                Text(
                    when (uiState.addMode) {
                        null -> "Add project"
                        AddProjectMode.GITHUB -> "Clone from GitHub"
                        AddProjectMode.URL -> "Clone from URL"
                        AddProjectMode.EMPTY_REPO -> "New empty repository"
                        AddProjectMode.NOTES -> "Notes only"
                    },
                    style = MaterialTheme.typography.titleLarge,
                    modifier = Modifier.semantics { heading() },
                )
            }
            when (uiState.addMode) {
                null -> {
                    ModeOption("Clone from GitHub", "Pick one of your repositories, or any public one", R.drawable.ms_hub) { onChooseMode(AddProjectMode.GITHUB) }
                    ModeOption("Clone from URL", "Any HTTPS git remote", R.drawable.ms_add_link) { onChooseMode(AddProjectMode.URL) }
                    ModeOption("From a folder on this phone", "Copies a folder into the app. .git, node_modules and .env files are skipped", R.drawable.ms_drive_folder_upload, onClick = onImportFolder)
                    ModeOption("New empty repository", "Start a fresh git repository on the phone", R.drawable.ms_code) { onChooseMode(AddProjectMode.EMPTY_REPO) }
                    ModeOption("Notes only", "No files or repository; memory and chats only", R.drawable.ms_description) { onChooseMode(AddProjectMode.NOTES) }
                }
                AddProjectMode.GITHUB -> GithubForm(uiState, onSearchGithub, onCloneGithub)
                AddProjectMode.URL -> UrlForm(uiState, onCloneUrl)
                AddProjectMode.EMPTY_REPO -> NameForm(uiState, showInitialCommit = true) { name, commit -> onCreateProject(name, PROJECT_TYPE_GIT_REPO, commit) }
                AddProjectMode.NOTES -> NameForm(uiState, showInitialCommit = false) { name, _ -> onCreateProject(name, PROJECT_TYPE_NOTES_ONLY, false) }
            }
            uiState.formError?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error) }
        }
    }
}

@Composable
private fun ModeOption(title: String, subtitle: String, icon: Int, onClick: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainer,
        shape = RoundedCornerShape(4.dp),
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(role = Role.Button, onClick = onClick),
    ) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            Icon(painterResource(icon), contentDescription = null, tint = MaterialTheme.colorScheme.primary)
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleSmall)
                Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun GithubForm(
    uiState: ProjectsUiState,
    onSearch: (String) -> Unit,
    onClone: (String, String, String?) -> Unit,
) {
    var query by rememberSaveable { mutableStateOf("") }
    var branch by rememberSaveable { mutableStateOf("") }
    var manual by rememberSaveable { mutableStateOf("") }
    if (uiState.githubUnavailable) {
        Text(
            "No GitHub account is connected. Connect one under Settings › Connections & abilities › Git accounts to list your repositories and clone private ones. Public repositories can be cloned by name.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        val parsed = ProjectsFormat.parseGithubRepo(manual)
        OutlinedTextField(
            value = manual, onValueChange = { manual = it }, singleLine = true,
            label = { Text("owner/repository") },
            placeholder = { Text("octocat/Hello-World") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
            modifier = Modifier.fillMaxWidth(),
        )
        BranchField(branch) { branch = it }
        PaButton(
            label = if (uiState.submitting) "Starting…" else "Clone",
            onClick = { parsed?.let { (owner, repo) -> onClone(owner, repo, branch) } },
            enabled = parsed != null && !uiState.submitting,
            modifier = Modifier.fillMaxWidth(), height = 48.dp,
        )
        return
    }
    OutlinedTextField(
        value = query,
        onValueChange = { query = it; onSearch(it) },
        singleLine = true,
        label = { Text("Search your repositories") },
        modifier = Modifier.fillMaxWidth(),
    )
    BranchField(branch) { branch = it }
    val uriHandler = androidx.compose.ui.platform.LocalUriHandler.current
    when {
        uiState.githubLoading && uiState.githubRepos == null -> Text("Loading repositories…", style = MaterialTheme.typography.bodyMedium)
        uiState.githubError != null -> Text(uiState.githubError, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
        uiState.githubNoAppRepos && query.isBlank() -> {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                Text(
                    "No repositories yet. Install PocketAgent App on the repos you want agents to use",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                PaButton(
                    label = "Install PocketAgent App",
                    onClick = {
                        try {
                            uriHandler.openUri(com.pocketagents.ui.accounts.GITHUB_APP_INSTALL_URL)
                        } catch (_: Exception) {}
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        uiState.githubRepos?.isEmpty() == true -> Text("No repositories match.", style = MaterialTheme.typography.bodyMedium)
    }
    uiState.githubRepos.orEmpty().take(50).forEach { repo ->
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainer,
            shape = RoundedCornerShape(4.dp),
            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp)
                .clickable(enabled = !uiState.submitting, role = Role.Button) { onClone(repo.owner, repo.name, branch) },
        ) {
            Column(Modifier.padding(12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(repo.fullName, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (repo.isPrivate) {
                        Icon(painterResource(R.drawable.ms_lock), contentDescription = "Private", modifier = Modifier.size(PaIconSize.Meta), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                val line = listOfNotNull(repo.defaultBranch, repo.description).joinToString(" · ")
                if (line.isNotBlank()) Text(line, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@Composable
private fun UrlForm(uiState: ProjectsUiState, onClone: (String, String?, String?) -> Unit) {
    var url by rememberSaveable { mutableStateOf("") }
    var branch by rememberSaveable { mutableStateOf("") }
    var name by rememberSaveable { mutableStateOf("") }
    OutlinedTextField(
        value = url, onValueChange = { url = it }, singleLine = true,
        label = { Text("Repository URL") },
        placeholder = { Text("https://github.com/owner/repo") },
        supportingText = { Text("HTTPS only. Private repositories use the account connected for that host.") },
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
        modifier = Modifier.fillMaxWidth(),
    )
    BranchField(branch) { branch = it }
    OutlinedTextField(
        value = name, onValueChange = { name = it }, singleLine = true,
        label = { Text("Project name (optional)") },
        modifier = Modifier.fillMaxWidth(),
    )
    PaButton(
        label = if (uiState.submitting) "Starting…" else "Clone",
        onClick = { onClone(url, branch, name) },
        enabled = url.isNotBlank() && !uiState.submitting,
        modifier = Modifier.fillMaxWidth(), height = 48.dp,
    )
}

@Composable
private fun NameForm(uiState: ProjectsUiState, showInitialCommit: Boolean, onCreate: (String, Boolean) -> Unit) {
    var name by rememberSaveable { mutableStateOf("") }
    var initialCommit by rememberSaveable { mutableStateOf(true) }
    OutlinedTextField(
        value = name, onValueChange = { name = it }, singleLine = true,
        label = { Text("Project name") },
        modifier = Modifier.fillMaxWidth(),
    )
    if (showInitialCommit) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Checkbox) { initialCommit = !initialCommit },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Checkbox(checked = initialCommit, onCheckedChange = null)
            Spacer(Modifier.size(8.dp))
            Column {
                Text("Create a first commit", style = MaterialTheme.typography.bodyLarge)
                Text("Lets agents work on their own branches right away.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
    PaButton(
        label = if (uiState.submitting) "Creating…" else "Create",
        onClick = { onCreate(name, initialCommit) },
        enabled = name.isNotBlank() && !uiState.submitting,
        modifier = Modifier.fillMaxWidth(), height = 48.dp,
    )
}

@Composable
private fun BranchField(value: String, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value, onValueChange = onChange, singleLine = true,
        label = { Text("Branch (optional)") },
        placeholder = { Text("default branch") },
        modifier = Modifier.fillMaxWidth(),
    )
}
