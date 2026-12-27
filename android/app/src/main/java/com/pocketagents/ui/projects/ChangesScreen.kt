package com.pocketagents.ui.projects

import androidx.activity.compose.BackHandler
import com.pocketagents.ui.theme.PaIconSize
import com.pocketagents.ui.theme.PaType
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.R
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.projects.detail.DetailEmpty
import com.pocketagents.ui.projects.detail.DiscardBranchSheet
import com.pocketagents.ui.projects.detail.NoteText
import com.pocketagents.ui.projects.detail.TwoLineTopBar
import com.pocketagents.ui.theme.JetBrainsMonoFamily
import androidx.compose.ui.text.font.FontWeight
import com.pocketagents.ui.theme.LocalPaColors
import com.pocketagents.ui.theme.groupItemShape

/**
 * What one chat changed on its branch (R1b): the files, one file's diff, and the three ways
 * out: keep (merge), push, or discard. Pushed from the chat menu or a branch card; Back goes
 * diff → file list → where the owner came from.
 */
@Composable
fun ChangesRoute(
    viewModel: ProjectsViewModel,
    state: ProjectsUiState,
    projectId: String,
    sessionId: String,
    chatTitle: String?,
    agentName: String?,
    onBack: () -> Unit,
    onAskCommit: () -> Unit,
) {
    LaunchedEffect(projectId, sessionId) {
        viewModel.refreshGitState(projectId)
        viewModel.openChanges(projectId, sessionId)
    }
    val git = state.gitStates[projectId]
    val work = git?.sessions?.firstOrNull { it.sessionId == sessionId }
    val changes = state.changes?.takeIf { it.projectId == projectId && it.sessionId == sessionId }
    val openFile = changes?.openPath?.let { path -> changes.files.firstOrNull { it.path == path } }
    val busy = sessionId in state.finishing
    val close = { viewModel.closeChanges(); onBack() }
    val up = { if (changes?.openPath != null) viewModel.closeChangedFile() else close() }
    BackHandler(onBack = up)

    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.noticeId) {
        val text = state.notice
        if (text != null) {
            viewModel.consumeNotice(state.noticeId)
            snackbar.showSnackbar(text)
        }
    }
    var discard by remember { mutableStateOf(false) }
    var publish by remember { mutableStateOf<String?>(null) }
    // A GitHub remote gets a pull request; any other remote a plain push; none, neither.
    val publishAction = when {
        git?.host == "github.com" -> "pr"
        git?.remoteUrl != null -> "push"
        else -> null
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            if (openFile != null) {
                TwoLineTopBar(title = openFile.path.substringAfterLast('/'), subtitle = openFile.path, onBack = up)
            } else {
                TwoLineTopBar(
                    title = "This chat's changes",
                    subtitle = work?.let { "Compared with ${it.baseBranch.ifBlank { git?.defaultBranch ?: "main" }}" }.orEmpty(),
                    onBack = up,
                )
            }
        },
        bottomBar = {
            if (work != null) {
                ChangesActions(
                    work = work,
                    busy = busy,
                    publishLabel = when (publishAction) { "pr" -> "Save to GitHub"; "push" -> "Save to ${git?.host ?: "remote"}"; else -> null },
                    base = work.baseBranch.ifBlank { git?.defaultBranch ?: "main" },
                    onAskCommit = { viewModel.closeChanges(); onAskCommit() },
                    onDiscard = { discard = true },
                    onPublish = { publish = publishAction },
                    onMerge = { viewModel.finishSession(projectId, sessionId, "merge") },
                )
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (busy) LinearProgressIndicator(Modifier.fillMaxWidth().semantics { contentDescription = "Working on this chat's changes" })
            when {
                git == null || changes == null || (changes.loading && work != null) ->
                    LinearProgressIndicator(Modifier.fillMaxWidth().semantics { contentDescription = "Loading changes" })
                work == null -> DetailEmpty("No changes", "These changes were kept or discarded.", R.drawable.ms_difference)
                changes.error != null -> DetailEmpty("Changes could not be read", changes.error, R.drawable.ms_difference)
                openFile != null -> DiffBody(changes, openFile)
                else -> FilesBody(changes, work, chatTitle, agentName, onOpen = viewModel::openChangedFile)
            }
        }
    }

    if (discard && work != null) {
        DiscardBranchSheet(
            work = work,
            chatTitle = chatTitle,
            onConfirm = { discard = false; viewModel.finishSession(projectId, sessionId, "discard") },
            onDismiss = { discard = false },
        )
    }
    val action = publish
    if (action != null && work != null) {
        PublishSessionDialog(
            session = work,
            action = action,
            onConfirm = { publish = null; viewModel.finishSession(projectId, sessionId, action) },
            onDismiss = { publish = null },
        )
    }
}

@Composable
private fun FilesBody(changes: ChangesState, work: SessionWork, chatTitle: String?, agentName: String?, onOpen: (ChangedFile) -> Unit) {
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 16.dp)) {
        item(key = "summary") {
            Surface(shape = RoundedCornerShape(20.dp), color = MaterialTheme.colorScheme.surfaceContainerLow, modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp)) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        "${BranchesFormat.plural(changes.files.size, "file")} changed · +${changes.additions} −${changes.deletions}",
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.semantics {
                            contentDescription = "${BranchesFormat.plural(changes.files.size, "file")}, ${changes.additions} lines added, ${changes.deletions} removed"
                        },
                    )
                    BranchesFormat.changesSecondary(work, chatTitle, agentName).takeIf { it.isNotEmpty() }?.let {
                        Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Text(
                        "On ${work.branch}",
                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = JetBrainsMonoFamily, fontWeight = FontWeight.Normal),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        if (changes.files.isEmpty()) {
            item(key = "none") { NoteText("No file differs from ${work.baseBranch.ifBlank { "the default branch" }}.") }
        }
        itemsIndexed(changes.files, key = { _, f -> "${f.status}:${f.path}" }) { index, file ->
            val shape = groupItemShape(index, changes.files.size)
            Surface(
                shape = shape,
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                modifier = Modifier.fillMaxWidth().padding(bottom = 2.dp).clip(shape).clickable(role = Role.Button) { onOpen(file) },
            ) {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(horizontal = 16.dp, vertical = 10.dp)
                        .semantics(mergeDescendants = true) {},
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    StatusBadge(file)
                    Column(Modifier.weight(1f)) {
                        Text(file.path.substringAfterLast('/'), style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            BranchesFormat.fileLine(file),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.StartEllipsis,
                        )
                    }
                    Counts(file)
                }
            }
        }
        if (changes.truncated) item(key = "truncated") { NoteText("More files changed than are listed.", small = true, modifier = Modifier.padding(top = 8.dp)) }
    }
}

@Composable
private fun StatusBadge(file: ChangedFile) {
    val letter = BranchesFormat.statusLetter(file)
    val (bg, fg) = when (letter) {
        "A" -> MaterialTheme.colorScheme.primaryContainer to MaterialTheme.colorScheme.onPrimaryContainer
        "D" -> MaterialTheme.colorScheme.errorContainer to MaterialTheme.colorScheme.onErrorContainer
        "R", "C" -> MaterialTheme.colorScheme.secondaryContainer to MaterialTheme.colorScheme.onSecondaryContainer
        else -> MaterialTheme.colorScheme.tertiaryContainer to MaterialTheme.colorScheme.onTertiaryContainer
    }
    Surface(shape = RoundedCornerShape(12.dp), color = bg, contentColor = fg, modifier = Modifier.size(40.dp).clearAndSetSemantics {}) {
        Box(contentAlignment = Alignment.Center) {
            Text(letter, style = MaterialTheme.typography.titleSmall.copy(fontFamily = JetBrainsMonoFamily))
        }
    }
}

@Composable
private fun Counts(file: ChangedFile) {
    val mono = MaterialTheme.typography.labelMedium.copy(fontFamily = JetBrainsMonoFamily, fontSize = PaType.labelSmall.fontSize)
    if (file.binary || file.untracked) {
        Text(if (file.binary) "binary" else "new", style = mono, color = MaterialTheme.colorScheme.onSurfaceVariant)
        return
    }
    Row(
        Modifier.semantics(mergeDescendants = true) { contentDescription = "${file.additions ?: 0} lines added, ${file.deletions ?: 0} removed" },
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("+${file.additions ?: 0}", style = mono, color = MaterialTheme.colorScheme.primary)
        Text("−${file.deletions ?: 0}", style = mono, color = MaterialTheme.colorScheme.error)
    }
}

@Composable
private fun DiffBody(changes: ChangesState, file: ChangedFile) {
    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            StatusBadge(file)
            Text(
                buildString {
                    append(statusWord(if (file.untracked) "A" else file.status))
                    file.oldPath?.let { append(" from ").append(it) }
                    if (file.untracked) append(" · unsaved edits")
                },
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Counts(file)
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        val patch = changes.patch
        when {
            changes.patchLoading -> LinearProgressIndicator(Modifier.fillMaxWidth().semantics { contentDescription = "Loading diff" })
            changes.patchError != null -> Text(changes.patchError, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp))
            patch == null -> NoteText("No diff.", modifier = Modifier.padding(16.dp))
            patch.binary -> NoteText("Binary file; no text diff.", modifier = Modifier.padding(16.dp))
            patch.lines.isEmpty() -> NoteText("No textual changes.", modifier = Modifier.padding(16.dp))
            else -> {
                val addBg = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.6f)
                val delBg = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.6f)
                val metaBg = MaterialTheme.colorScheme.surfaceContainer
                LazyColumn(
                    Modifier.fillMaxSize().semantics { contentDescription = "Changes in ${file.path}" },
                    contentPadding = PaddingValues(vertical = 4.dp),
                ) {
                    itemsIndexed(patch.lines, key = { index, _ -> index }) { _, line ->
                        val (bg, fg) = when (line.kind) {
                            DiffLineKind.ADD -> addBg to MaterialTheme.colorScheme.onSurface
                            DiffLineKind.DEL -> delBg to MaterialTheme.colorScheme.onSurface
                            DiffLineKind.HUNK, DiffLineKind.META -> metaBg to MaterialTheme.colorScheme.onSurfaceVariant
                            DiffLineKind.NOTE -> Color.Transparent to MaterialTheme.colorScheme.onSurfaceVariant
                            DiffLineKind.CONTEXT -> Color.Transparent to MaterialTheme.colorScheme.onSurface
                        }
                        Text(
                            line.text.ifEmpty { " " },
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = JetBrainsMonoFamily),
                            color = fg,
                            modifier = Modifier.fillMaxWidth().background(bg).padding(horizontal = 12.dp, vertical = 1.dp),
                        )
                    }
                    if (patch.truncated) item(key = "cut") { NoteText("Diff truncated for size.", small = true, modifier = Modifier.padding(16.dp)) }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ChangesActions(
    work: SessionWork,
    busy: Boolean,
    publishLabel: String?,
    base: String,
    onAskCommit: () -> Unit,
    onDiscard: () -> Unit,
    onPublish: () -> Unit,
    onMerge: () -> Unit,
) {
    Surface(color = MaterialTheme.colorScheme.surfaceContainer, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.navigationBarsPadding().padding(horizontal = 12.dp, vertical = 8.dp)) {
            if (work.dirty > 0) {
                Row(Modifier.fillMaxWidth().padding(start = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(painterResource(R.drawable.ms_error), contentDescription = null, tint = LocalPaColors.current.ask, modifier = Modifier.size(PaIconSize.Button))
                    Text(
                        BranchesFormat.uncommittedNote(work.dirty),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = onAskCommit, modifier = Modifier.heightIn(min = 48.dp)) { Text("Ask to finish") }
                }
            }
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                PaButton(label = "Discard", onClick = onDiscard, kind = PaButtonKind.DANGER_OUTLINED, enabled = !busy, height = 48.dp)
                Spacer(Modifier.weight(1f))
                if (publishLabel != null) {
                    PaButton(
                        label = publishLabel, onClick = onPublish, kind = PaButtonKind.TONAL, height = 48.dp,
                        enabled = !busy && work.dirty == 0 && work.ahead > 0,
                        leadingIcon = { Icon(painterResource(R.drawable.ms_cloud_upload), contentDescription = null, modifier = Modifier.size(PaIconSize.Button)) },
                    )
                }
                PaButton(
                    label = "Keep", onClick = onMerge, kind = PaButtonKind.FILLED, height = 48.dp,
                    enabled = !busy && work.dirty == 0 && work.ahead > 0,
                )
            }
            Text(
                if (publishLabel != null) "Keep adds the changes to $base on this phone. $publishLabel sends them for review as a pull request."
                else "Keep adds the changes to $base on this phone.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp),
            )
        }
    }
}
