package com.pocketagents.ui.attach

import androidx.compose.foundation.Image
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.InputChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.rememberAsyncImagePainter
import com.pocketagents.R
import com.pocketagents.ui.blocks.Block
import com.pocketagents.ui.projects.detail.DetailSheet
import com.pocketagents.ui.projects.detail.LeadIcon
import com.pocketagents.ui.projects.detail.NoteText
import com.pocketagents.ui.projects.detail.SheetAction
import com.pocketagents.ui.projects.detail.SheetTitle
import com.pocketagents.ui.projects.detail.fileIcon
import com.pocketagents.ui.theme.groupItemShape

private fun kindIcon(kind: AttachKind): Int = when (kind) {
    AttachKind.IMAGE -> R.drawable.ms_image
    AttachKind.CODE -> R.drawable.ms_code
    AttachKind.FILE -> R.drawable.ms_description
}

/**
 * One attached file: 36dp thumbnail or kind icon, name, a second line. With [onRemove] it
 * is a composer chip with a 48dp remove button; without, the read-only chip of a sent message.
 */
@Composable
internal fun AttachmentChip(
    name: String,
    line: String,
    kind: AttachKind,
    modifier: Modifier = Modifier,
    previewUri: String? = null,
    busy: Boolean = false,
    failed: Boolean = false,
    container: Color = MaterialTheme.colorScheme.surfaceContainerHigh,
    onRemove: (() -> Unit)? = null,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = container,
        contentColor = MaterialTheme.colorScheme.onSurface,
        modifier = modifier.height(48.dp).widthIn(max = 240.dp).semantics(mergeDescendants = true) {},
    ) {
        Row(
            Modifier.padding(start = 6.dp, end = if (onRemove == null) 12.dp else 0.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = if (failed) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.surfaceContainerHighest,
                modifier = Modifier.size(36.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    when {
                        busy -> CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                        previewUri != null && !failed -> Image(
                            painter = rememberAsyncImagePainter(previewUri),
                            contentDescription = null,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier.size(36.dp).clip(RoundedCornerShape(10.dp)),
                        )
                        else -> Icon(
                            painterResource(kindIcon(kind)),
                            contentDescription = null,
                            tint = if (failed) MaterialTheme.colorScheme.onErrorContainer else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(PaIconSize.Button),
                        )
                    }
                }
            }
            Column(Modifier.weight(1f, fill = false)) {
                Text(name, style = MaterialTheme.typography.bodySmall, lineHeight = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    line,
                    style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal,
                    lineHeight = 15.sp,
                    color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (onRemove != null) {
                IconButton(onClick = onRemove, modifier = Modifier.size(48.dp)) {
                    Icon(
                        painterResource(R.drawable.ms_close),
                        contentDescription = "Remove $name",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(PaIconSize.Inline),
                    )
                }
            }
        }
    }
}

/** The files waiting above the composer. */
@Composable
internal fun ComposerAttachmentRow(attachments: List<ComposerAttachment>, onRemove: (String) -> Unit, modifier: Modifier = Modifier) {
    if (attachments.isEmpty()) return
    Row(
        modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        attachments.forEach { a ->
            key(a.id) {
                AttachmentChip(
                    name = a.name,
                    line = AttachFormat.chipLine(a),
                    kind = a.kind,
                    previewUri = a.previewUri,
                    busy = a.status == AttachStatus.COPYING,
                    failed = a.status == AttachStatus.FAILED,
                    onRemove = { onRemove(a.id) },
                )
            }
        }
    }
}

/** Read-only chips of a sent message, shown above its bubble. */
@Composable
internal fun MessageFileChips(files: List<Block.FileChip>, modifier: Modifier = Modifier) {
    if (files.isEmpty()) return
    Column(modifier, horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        files.forEach { f ->
            key(f.id) {
                AttachmentChip(
                    name = f.name,
                    line = AttachFormat.line(f.sizeBytes, f.source != "upload"),
                    kind = AttachFormat.kindOf(f.name),
                    container = MaterialTheme.colorScheme.secondaryContainer,
                )
            }
        }
    }
}

@Composable
private fun FileRow(file: ProjectFileRef, index: Int, count: Int, onClick: () -> Unit) {
    val shape = groupItemShape(index, count)
    Surface(
        shape = shape,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth().clip(shape).clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Attach ${file.path}" },
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            LeadIcon(fileIcon(file.path))
            Column(Modifier.weight(1f)) {
                Text(file.name, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    file.path,
                    style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** Project files matching the `@name` being typed, above the composer. */
@Composable
internal fun MentionSuggestions(
    query: String,
    files: List<ProjectFileRef>?,
    projectName: String,
    onPick: (ProjectFileRef) -> Unit,
    modifier: Modifier = Modifier,
) {
    val matches = if (files == null) emptyList() else AttachFormat.suggestions(files, query)
    Column(modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        when {
            files == null -> NoteText("Reading the files of $projectName…", small = true)
            files.isEmpty() -> NoteText("No files in $projectName yet.", small = true)
            matches.isEmpty() -> NoteText("No file in $projectName matches “$query”", small = true)
            else -> matches.forEachIndexed { i, f -> key(f.path) { FileRow(f, i, matches.size) { onPick(f) } } }
        }
    }
}

/** The + sheet: where the file comes from. */
@Composable
internal fun AttachSheet(
    projectName: String,
    onPhoto: () -> Unit,
    onFile: () -> Unit,
    onProjectFile: () -> Unit,
    onDismiss: () -> Unit,
    /** "For this message": the model and skill lines, or null to leave the section out. */
    modelLine: String? = null,
    skillLine: String? = null,
    onModel: () -> Unit = {},
    onSkill: () -> Unit = {},
) {
    DetailSheet(onDismiss) {
        SheetTitle("Attach")
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            SheetAction(R.drawable.ms_photo_library, "Photo or screenshot", 0, 3, onPhoto, supporting = "From the Android photo picker")
            SheetAction(R.drawable.ms_attach_file, "File", 1, 3, onFile, supporting = "From Files, Drive or Downloads")
            SheetAction(R.drawable.ms_folder_open, "Project file", 2, 3, onProjectFile, supporting = "From $projectName. You can also type @ and a name.")
        }
        if (modelLine != null && skillLine != null) {
            Text("For this message", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.padding(top = 8.dp, start = 4.dp))
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                SheetAction(R.drawable.ms_bolt, "Model", 0, 2, onModel, supporting = modelLine)
                SheetAction(R.drawable.ms_extension, "Use a skill", 1, 2, onSkill, supporting = skillLine)
            }
        }
    }
}

/** Model for the next message only: the agent's own, Fast or Pro. */
@Composable
internal fun MessageModelSheet(agentModelLabel: String, current: String?, onPick: (String?) -> Unit, onDismiss: () -> Unit) {
    DetailSheet(onDismiss) {
        SheetTitle("Model for this message")
        NoteText("Only this message. The agent keeps its own setting.")
        val options = listOf(Triple(null, "Agent default ($agentModelLabel)", R.drawable.ms_tune), Triple("@fast", "Fast", R.drawable.ms_bolt), Triple("@reasoning", "Pro", R.drawable.ms_psychology))
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            options.forEachIndexed { i, (value, label, icon) ->
                SheetAction(icon, label + if (current == value) " · selected" else "", i, options.size, { onPick(value) })
            }
        }
    }
}

/** An enabled skill the agent follows for the next message only (`chat.send {skill}`). */
@Composable
internal fun MessageSkillSheet(skills: List<Pair<String, String>>, current: String?, onPick: (String?) -> Unit, onDismiss: () -> Unit) {
    DetailSheet(onDismiss) {
        SheetTitle("Use a skill")
        NoteText(if (skills.isEmpty()) "No skills are on. Add or turn one on in Settings › Connections & abilities › Skills."
            else "The agent follows it for this message only.")
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            skills.forEachIndexed { i, (name, description) ->
                SheetAction(R.drawable.ms_extension, name + if (current == name) " · selected" else "", i, skills.size, { onPick(name) },
                    supporting = description.takeIf { it.isNotBlank() })
            }
        }
    }
}

/** Model and skill chosen for the next message, as removable chips above the composer. */
@Composable
internal fun MessageOptionChips(model: String?, skill: String?, onClearModel: () -> Unit, onClearSkill: () -> Unit) {
    if (model == null && skill == null) return
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        model?.let { m ->
            InputChip(selected = true, onClick = onClearModel,
                label = { Text("${if (m == "@fast") "Fast" else "Pro"} for this message") },
                leadingIcon = { Icon(painterResource(R.drawable.ms_bolt), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)) },
                trailingIcon = { Icon(painterResource(R.drawable.ms_close), contentDescription = "Back to the agent's model", modifier = Modifier.size(PaIconSize.Inline)) })
        }
        skill?.let { k ->
            InputChip(selected = true, onClick = onClearSkill,
                label = { Text(k, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                leadingIcon = { Icon(painterResource(R.drawable.ms_extension), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)) },
                trailingIcon = { Icon(painterResource(R.drawable.ms_close), contentDescription = "Remove skill $k", modifier = Modifier.size(PaIconSize.Inline)) })
        }
    }
}

/** Pick one file that is already in the project. */
@Composable
internal fun ProjectFileSheet(
    projectName: String,
    files: List<ProjectFileRef>?,
    loading: Boolean,
    onPick: (ProjectFileRef) -> Unit,
    onDismiss: () -> Unit,
) {
    DetailSheet(onDismiss) {
        SheetTitle("Project file")
        NoteText("$projectName. The agent reads it from the project folder; nothing is copied.")
        when {
            files == null || (loading && files.isEmpty()) -> NoteText("Reading files…", small = true)
            files.isEmpty() -> NoteText("No files in this project yet.", small = true)
            else -> LazyColumn(Modifier.fillMaxWidth().heightIn(max = 420.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                itemsIndexed(files, key = { _, f -> f.path }) { i, f -> FileRow(f, i, files.size) { onPick(f) } }
            }
        }
    }
}
