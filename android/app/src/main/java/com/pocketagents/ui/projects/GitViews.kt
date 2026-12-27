package com.pocketagents.ui.projects

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.pocketagents.R
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.theme.JetBrainsMonoFamily

private const val MAX_PREVIEW_COMMITS = 8

/** Owner push confirmation: what goes where, with the commit list (§7). Never forced. */
@Composable
fun PushConfirmDialog(preview: PushPreview, pushing: Boolean, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    val count = if (preview.commitCount == 1) "1 commit" else "${preview.commitCount} commits"
    AlertDialog(
        onDismissRequest = { if (!pushing) onDismiss() },
        title = { Text("Push $count to ${preview.remote}/${preview.branch}?") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                remoteLabel(preview.remoteUrl)?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (preview.isDefaultBranch) {
                    Text(
                        "This updates the default branch on the remote.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }
                Spacer(Modifier.size(4.dp))
                preview.commits.take(MAX_PREVIEW_COMMITS).forEach { commit ->
                    Text(
                        "${commit.oid.take(7)} ${commit.subject}",
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = JetBrainsMonoFamily),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                val rest = preview.commitCount - minOf(preview.commits.size, MAX_PREVIEW_COMMITS)
                if (rest > 0) Text("and $rest more", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        },
        confirmButton = {
            PaButton(label = if (pushing) "Pushing…" else "Push", onClick = onConfirm, enabled = !pushing, height = 48.dp)
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !pushing, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") }
        },
    )
}

/** Session finish via push or PR: the branch is published and the local session branch removed. */
@Composable
fun PublishSessionDialog(session: SessionWork, action: String, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (action == "pr") "Save to GitHub?" else "Save to the remote?") },
        text = {
            Text(
                (if (action == "pr") "Sends this chat's changes to GitHub and opens a pull request into the default branch, so they can be reviewed there."
                else "Sends this chat's changes to the remote as their own branch.") +
                    " The copy on this phone is removed afterwards. Branch: ${session.branch}.",
            )
        },
        confirmButton = { PaButton(label = if (action == "pr") "Save to GitHub" else "Save", onClick = onConfirm, height = 48.dp) },
        dismissButton = { TextButton(onClick = onDismiss, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") } },
    )
}

/**
 * Changes view: changed files with line counts → one file's unified diff (monospace,
 * additions/deletions tinted and prefixed, capped). Full screen; Back returns to the list,
 * then to Projects.
 */
@Composable
fun ChangesDialog(
    state: ChangesState,
    onOpenFile: (ChangedFile) -> Unit,
    onCloseFile: () -> Unit,
    onClose: () -> Unit,
) {
    Dialog(
        onDismissRequest = { if (state.openPath != null) onCloseFile() else onClose() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        BackHandler(enabled = state.openPath != null, onBack = onCloseFile)
        Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = { if (state.openPath != null) onCloseFile() else onClose() }) {
                        Icon(painterResource(R.drawable.ms_arrow_back), contentDescription = if (state.openPath != null) "Back to changed files" else "Close changes")
                    }
                    Column(Modifier.weight(1f)) {
                        Text(
                            state.openPath ?: "Changes",
                            style = MaterialTheme.typography.titleMedium,
                            maxLines = 1,
                            overflow = TextOverflow.StartEllipsis,
                            modifier = Modifier.semantics { heading() },
                        )
                        val subtitle = if (state.openPath == null) {
                            listOfNotNull(
                                state.label.takeIf { it.isNotBlank() },
                                if (state.loading) null else "${state.files.size} file${if (state.files.size == 1) "" else "s"} · +${state.additions} −${state.deletions}",
                            ).joinToString(" · ")
                        } else state.label
                        if (subtitle.isNotBlank()) {
                            Text(subtitle, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                if (state.openPath == null) FileList(state, onOpenFile) else PatchView(state)
            }
        }
    }
}

@Composable
private fun FileList(state: ChangesState, onOpenFile: (ChangedFile) -> Unit) {
    when {
        state.loading -> LinearProgressIndicator(Modifier.fillMaxWidth().semantics { contentDescription = "Loading changes" })
        state.error != null -> Message(state.error, error = true)
        state.files.isEmpty() -> Message("No changes.")
        else -> LazyColumn(contentPadding = PaddingValues(vertical = 4.dp)) {
            items(state.files, key = { "${it.status}:${it.path}" }) { file ->
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(role = Role.Button) { onOpenFile(file) }
                        .padding(horizontal = 16.dp, vertical = 8.dp)
                        .semantics(mergeDescendants = true) { contentDescription = "${statusWord(file.status)} ${file.path}, ${countsDescription(file)}" },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Surface(
                        shape = RoundedCornerShape(4.dp),
                        color = statusColor(file.status).copy(alpha = 0.16f),
                        contentColor = statusColor(file.status),
                        modifier = Modifier.widthIn(min = 28.dp),
                    ) {
                        Text(
                            if (file.untracked) "U" else file.status,
                            style = MaterialTheme.typography.labelMedium.copy(fontFamily = JetBrainsMonoFamily),
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                    Column(Modifier.weight(1f)) {
                        Text(file.path.substringAfterLast('/'), style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        val dir = file.path.substringBeforeLast('/', "")
                        val sub = listOfNotNull(dir.takeIf { it.isNotBlank() }, file.oldPath?.let { "from $it" }).joinToString(" · ")
                        if (sub.isNotBlank()) Text(sub, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.StartEllipsis)
                    }
                    Text(
                        counts(file),
                        style = MaterialTheme.typography.labelMedium.copy(fontFamily = JetBrainsMonoFamily),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (state.truncated) item(key = "truncated") { Message("More files changed than are listed.") }
        }
    }
}

@Composable
private fun PatchView(state: ChangesState) {
    val patch = state.patch
    when {
        state.patchLoading -> LinearProgressIndicator(Modifier.fillMaxWidth().semantics { contentDescription = "Loading diff" })
        state.patchError != null -> Message(state.patchError, error = true)
        patch == null -> Message("No diff.")
        patch.binary -> Message("Binary file; no text diff.")
        patch.lines.isEmpty() -> Message("No textual changes.")
        else -> {
            val addBg = MaterialTheme.colorScheme.primary.copy(alpha = 0.14f)
            val delBg = MaterialTheme.colorScheme.error.copy(alpha = 0.14f)
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 4.dp)) {
                itemsIndexed(patch.lines, key = { index, _ -> index }) { _, line ->
                    val (bg, fg) = when (line.kind) {
                        DiffLineKind.ADD -> addBg to MaterialTheme.colorScheme.onSurface
                        DiffLineKind.DEL -> delBg to MaterialTheme.colorScheme.onSurface
                        DiffLineKind.HUNK -> MaterialTheme.colorScheme.surfaceContainerHigh to MaterialTheme.colorScheme.onSurfaceVariant
                        DiffLineKind.META, DiffLineKind.NOTE -> Color.Transparent to MaterialTheme.colorScheme.onSurfaceVariant
                        DiffLineKind.CONTEXT -> Color.Transparent to MaterialTheme.colorScheme.onSurface
                    }
                    Text(
                        line.text.ifEmpty { " " },
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = JetBrainsMonoFamily),
                        color = fg,
                        modifier = Modifier.fillMaxWidth().background(bg).padding(horizontal = 12.dp, vertical = 1.dp),
                    )
                }
                if (patch.truncated) item(key = "cut") { Message("Diff truncated for size.") }
            }
        }
    }
}

@Composable
private fun Message(text: String, error: Boolean = false) {
    Text(
        text,
        style = MaterialTheme.typography.bodyMedium,
        color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(16.dp),
    )
}

@Composable
private fun statusColor(status: String): Color = when (status) {
    "A", "?" -> MaterialTheme.colorScheme.primary
    "D" -> MaterialTheme.colorScheme.error
    else -> MaterialTheme.colorScheme.onSurfaceVariant
}

internal fun statusWord(status: String): String = when (status) {
    "A" -> "Added"
    "D" -> "Deleted"
    "R" -> "Renamed"
    "C" -> "Copied"
    "?" -> "New, untracked"
    "U" -> "Conflicted"
    else -> "Modified"
}

internal fun counts(file: ChangedFile): String = when {
    file.binary -> "binary"
    file.untracked -> "new"
    else -> "+${file.additions ?: 0} −${file.deletions ?: 0}"
}

private fun countsDescription(file: ChangedFile): String = when {
    file.binary -> "binary file"
    file.untracked -> "not yet added"
    else -> "${file.additions ?: 0} lines added, ${file.deletions ?: 0} removed"
}

/** `https://github.com/octo/demo.git` → `github.com/octo/demo`. */
internal fun remoteLabel(url: String): String? {
    if (url.isBlank()) return null
    return runCatching {
        val uri = java.net.URI(url)
        val host = uri.host ?: return null
        host + uri.path.orEmpty().removeSuffix(".git").removeSuffix("/")
    }.getOrNull()
}
