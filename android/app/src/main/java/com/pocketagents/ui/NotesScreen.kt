package com.pocketagents.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.R
import com.pocketagents.ui.components.PaFilterChip
import com.pocketagents.ui.theme.*
import java.util.UUID

// ==== UI State Model ====

data class NoteItem(
    val id: String,
    val title: String,
    val body: String,
    val tags: List<String> = emptyList(),
    val source: String = "agent",
    val supersededBy: String? = null,
    val updatedAt: Long = 0,
    val path: String = "",
    val projectId: String? = null,
)

data class NotesUiState(
    val notes: List<NoteItem> = emptyList(),
    val query: String = "",
    val tagFilter: String = "All",
    val isEditorOpen: Boolean = false,
    val editingId: String? = null,
    val editorTitle: String = "",
    val editorBody: String = "",
    val editorTags: String = "",
    val editorSource: String = "agent",
    val openNote: NoteItem? = null,
    val error: String? = null,
    val memoryScope: String = "project", // "project" or "global"
    val staleNotesCount: Int = 0,
    val staleNotesAgent: String = "",
    val activeProjectId: String = "",
    val activeProjectName: String = "Current project",
)

// ==== Pure state transitions (testable without Compose) ====

object NotesScreenState {
    val SOURCES = listOf("agent", "user", "summary")
    val FILTER_TAGS = listOf("All", "agent", "user", "summary")

    fun filteredNotes(uiState: NotesUiState): List<NoteItem> {
        val q = uiState.query.lowercase()
        val tag = uiState.tagFilter
        val scope = uiState.memoryScope
        return uiState.notes
            .filter { it.supersededBy == null }
            .filter {
                scope != "project" || uiState.activeProjectId.isBlank() || it.projectId == uiState.activeProjectId
            }
            .filter { tag == "All" || it.tags.contains(tag) || it.source == tag }
            .filter {
                q.isEmpty() ||
                    it.title.lowercase().contains(q) ||
                    it.body.lowercase().contains(q) ||
                    it.path.lowercase().contains(q) ||
                    it.tags.any { t -> t.lowercase().contains(q) }
            }
            .sortedByDescending { it.updatedAt }
    }

    fun withQuery(uiState: NotesUiState, query: String): NotesUiState =
        uiState.copy(query = query, openNote = null)

    fun withTagFilter(uiState: NotesUiState, tag: String): NotesUiState =
        uiState.copy(tagFilter = tag, openNote = null)

    fun withScope(uiState: NotesUiState, scope: String): NotesUiState =
        uiState.copy(memoryScope = scope, openNote = null)

    fun selectNote(uiState: NotesUiState, note: NoteItem): NotesUiState =
        uiState.copy(openNote = note)

    fun clearSelection(uiState: NotesUiState): NotesUiState =
        uiState.copy(openNote = null)

    fun openEditor(uiState: NotesUiState, note: NoteItem?): NotesUiState =
        uiState.copy(
            isEditorOpen = true,
            editingId = note?.id,
            editorTitle = note?.title ?: "",
            editorBody = note?.body ?: "",
            editorTags = note?.tags?.joinToString(",") ?: "",
            editorSource = note?.source ?: "agent",
            openNote = null,
        )

    fun closeEditor(uiState: NotesUiState): NotesUiState =
        uiState.copy(
            isEditorOpen = false,
            editingId = null,
            editorTitle = "",
            editorBody = "",
            editorTags = "",
            editorSource = "agent",
        )

    fun newNoteId(): String = UUID.randomUUID().toString()

    fun relativeTime(updatedAt: Long, now: Long = System.currentTimeMillis()): String {
        val ms = now - updatedAt
        if (ms < 0) return "just now"
        val secs = ms / 1000
        if (secs < 60) return "$secs sec ago"
        val mins = ms / (1000 * 60)
        if (mins < 60) return "$mins min ago"
        val hours = ms / (1000 * 60 * 60)
        if (hours < 24) return "$hours hr ago"
        val days = ms / (1000 * 60 * 60 * 24)
        return "$days day ago"
    }

    fun formatAge(updatedAt: Long, now: Long = System.currentTimeMillis()): String {
        val ms = now - updatedAt
        if (ms < 0) return "just now"
        val days = ms / (1000 * 60 * 60 * 24)
        return when {
            days == 0L -> {
                val hours = ms / (1000 * 60 * 60)
                if (hours == 0L) {
                    val mins = ms / (1000 * 60)
                    if (mins == 0L) "Just now" else "$mins min ago"
                } else {
                    "$hours hr ago"
                }
            }
            days == 1L -> "Yesterday"
            else -> "$days days ago"
        }
    }
}

// ==== Editor dialog ====

@Composable
fun NoteEditorDialog(
    uiState: NotesUiState,
    onDismiss: () -> Unit,
    onSave: (title: String, body: String, tags: List<String>, source: String, supersedes: String?) -> Unit,
) {
    var title by remember(uiState.editorTitle) { mutableStateOf(uiState.editorTitle) }
    var bodyText by remember(uiState.editorBody) { mutableStateOf(uiState.editorBody) }
    var tags by remember(uiState.editorTags) { mutableStateOf(uiState.editorTags) }
    var source by remember(uiState.editorSource) { mutableStateOf(uiState.editorSource) }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = MaterialTheme.colorScheme.surfaceContainer,
        titleContentColor = MaterialTheme.colorScheme.onSurface,
        textContentColor = MaterialTheme.colorScheme.onSurface,
        shape = RoundedCornerShape(20.dp),
        title = {
            Text(
                text = if (uiState.editingId != null) "Edit note" else "New note",
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(
                modifier = Modifier.padding(vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    label = { Text("Title") },
                    shape = RoundedCornerShape(12.dp),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = bodyText,
                    onValueChange = { bodyText = it },
                    label = { Text("Body") },
                    shape = RoundedCornerShape(12.dp),
                    maxLines = 5,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = tags,
                    onValueChange = { tags = it },
                    label = { Text("Tags (comma separated)") },
                    shape = RoundedCornerShape(12.dp),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    NotesScreenState.SOURCES.forEach { s ->
                        val selected = source == s
                        FilterChip(
                            selected = selected,
                            onClick = { source = s },
                            label = { Text(s.replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }) },
                        )
                    }
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    val tagList = tags.split(",").map { it.trim() }.filter { it.isNotEmpty() }
                    onSave(title, bodyText, tagList, source, uiState.editingId)
                    onDismiss()
                },
            ) {
                Text(if (uiState.editingId != null) "Save" else "Create")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel")
            }
        },
    )
}

// ==== NotesScreen Renovated (M3 Expressive) ====

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun NotesScreen(
    uiState: NotesUiState,
    onQueryChange: (String) -> Unit = {},
    onTagSelected: (String) -> Unit = {},
    onScopeSelected: (String) -> Unit = {},
    onSelectNote: (NoteItem) -> Unit = {},
    onClearSelection: () -> Unit = {},
    onEditNote: (NoteItem) -> Unit = {},
    onDelete: (String) -> Unit = {},
    onNewNote: () -> Unit = {},
    onDismissEditor: () -> Unit = {},
    onSave: (title: String, body: String, tags: List<String>, source: String, supersedes: String?) -> Unit = { _, _, _, _, _ -> },
    onReviewStale: () -> Unit = {},
    projects: List<ProjectItem> = emptyList(),
    onProjectSelected: (String) -> Unit = {},
    memoryPrefs: MemoryPrefs? = null,
    modifier: Modifier = Modifier,
) {
    BackHandler(enabled = uiState.isEditorOpen || uiState.openNote != null) {
        if (uiState.isEditorOpen) onDismissEditor()
        else onClearSelection()
    }

    val context = LocalContext.current
    val effectivePrefs = remember(context, memoryPrefs) {
        memoryPrefs ?: MemoryPrefs.create(context)
    }

    // Pinned notes set state
    var pinnedNotes by remember { mutableStateOf(effectivePrefs.getPinnedNotes()) }

    fun togglePin(noteId: String) {
        effectivePrefs.togglePin(noteId)
        pinnedNotes = effectivePrefs.getPinnedNotes()
    }

    var armedNoteId by rememberSaveable(uiState.openNote?.id) { mutableStateOf<String?>(null) }
    var projectMenu by remember { mutableStateOf(false) }
    val filtered = NotesScreenState.filteredNotes(uiState)

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.surface),
    ) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 96.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Large Top Title: "Memory"
            item(key = "title") {
                Text(
                    text = stringResource(R.string.memory_title),
                    style = MaterialTheme.typography.displaySmall,
                    fontWeight = FontWeight.Medium,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.padding(top = 16.dp, bottom = 4.dp),
                )
            }

            // Docked Search Bar (M3 Expressive pill)
            item(key = "search_bar") {
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = MaterialTheme.colorScheme.surfaceContainerHigh,
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(56.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ms_search),
                            contentDescription = stringResource(R.string.memory_search_placeholder),
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(PaIconSize.Standard),
                        )
                        TextField(
                            value = uiState.query,
                            onValueChange = onQueryChange,
                            placeholder = {
                                Text(
                                    text = stringResource(R.string.memory_search_placeholder),
                                    style = MaterialTheme.typography.bodyLarge,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f),
                                )
                            },
                            colors = TextFieldDefaults.colors(
                                focusedContainerColor = Color.Transparent,
                                unfocusedContainerColor = Color.Transparent,
                                focusedIndicatorColor = Color.Transparent,
                                unfocusedIndicatorColor = Color.Transparent,
                                cursorColor = MaterialTheme.colorScheme.primary,
                                focusedTextColor = MaterialTheme.colorScheme.onSurface,
                                unfocusedTextColor = MaterialTheme.colorScheme.onSurface,
                            ),
                            textStyle = MaterialTheme.typography.bodyLarge,
                            singleLine = true,
                            modifier = Modifier
                                .weight(1f)
                                .semantics {
                                    contentDescription = "Search memory input"
                                },
                        )
                        if (uiState.query.isNotEmpty()) {
                            IconButton(
                                onClick = { onQueryChange("") },
                                modifier = Modifier.size(48.dp),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ms_close),
                                    contentDescription = stringResource(R.string.memory_clear_search),
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(PaIconSize.Button),
                                )
                            }
                        }
                    }
                }
            }

            // Filter Chips (Project vs All memory)
            item(key = "filter_chips") {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box {
                        PaFilterChip(
                            label = "${uiState.activeProjectName} ▾",
                            selected = uiState.memoryScope == "project",
                            onClick = {
                                if (uiState.memoryScope != "project") {
                                    onScopeSelected("project")
                                }
                                projectMenu = true
                            },
                        )
                        DropdownMenu(expanded = projectMenu, onDismissRequest = { projectMenu = false }) {
                            projects.forEach { project ->
                                DropdownMenuItem(text = { Text(project.name) }, onClick = {
                                    projectMenu = false
                                    onProjectSelected(project.id)
                                    onScopeSelected("project")
                                })
                            }
                        }
                    }
                    PaFilterChip(
                        label = "All memory",
                        selected = uiState.memoryScope == "global",
                        onClick = { onScopeSelected("global") },
                    )
                }
            }

            // Notes list or Empty state
            if (filtered.isNotEmpty()) {
                item(key = "notes_group") {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        filtered.forEachIndexed { index, note ->
                            val shape = groupItemShape(index, filtered.size)
                            val isPinned = pinnedNotes.contains(note.id)
                            Surface(
                                shape = shape,
                                color = MaterialTheme.colorScheme.surfaceContainerLow,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .defaultMinSize(minHeight = 72.dp)
                                    .clickable { onSelectNote(note) },
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 16.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                                ) {
                                    Icon(
                                        painter = painterResource(R.drawable.ms_description),
                                        contentDescription = null,
                                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.size(PaIconSize.Standard),
                                    )
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(2.dp),
                                    ) {
                                        Text(
                                            text = note.title,
                                            style = MaterialTheme.typography.titleMedium,
                                            fontWeight = FontWeight.Medium,
                                            color = MaterialTheme.colorScheme.onSurface,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        val displayPath = note.path
                                        val timeStr = NotesScreenState.formatAge(note.updatedAt)
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            // Paths can be long keys (e.g. browser flows); keep one line, time always visible.
                                            if (displayPath.isNotEmpty()) Text(
                                                text = displayPath,
                                                fontFamily = RobotoMonoFamily,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f, fill = false),
                                            )
                                            Text(
                                                text = if (displayPath.isNotEmpty()) "· $timeStr" else timeStr,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                maxLines = 1,
                                                softWrap = false,
                                            )
                                        }
                                    }
                                    IconButton(
                                        onClick = { togglePin(note.id) },
                                        modifier = Modifier.size(48.dp),
                                    ) {
                                        Icon(
                                            painter = painterResource(R.drawable.ms_push_pin),
                                            contentDescription = if (isPinned) stringResource(R.string.memory_unpin_note) else stringResource(R.string.memory_pin_note),
                                            tint = if (isPinned) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                                            modifier = Modifier.size(PaIconSize.Button),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                // Empty state: "No notes match"
                item(key = "empty_state") {
                    Card(
                        shape = RoundedCornerShape(20.dp),
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 16.dp),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.memory_empty_title),
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            val scopeName = if (uiState.memoryScope == "project") "the ${uiState.activeProjectName} project" else "memory"
                            Text(
                                text = stringResource(R.string.memory_empty_message, scopeName, uiState.query),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Spacer(Modifier.height(4.dp))
                            FilledTonalButton(
                                onClick = { onQueryChange("") },
                            ) {
                                Text(stringResource(R.string.memory_clear_search))
                            }
                        }
                    }
                }
            }

            // Stale notes card (only when runtime reports stale notes > 0)
            if (uiState.staleNotesCount > 0) {
                item(key = "stale_notes_card") {
                    Card(
                        shape = RoundedCornerShape(20.dp),
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.memory_stale_title, uiState.staleNotesCount),
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            Text(
                                text = stringResource(R.string.memory_stale_body),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            FilledTonalButton(
                                onClick = onReviewStale,
                                modifier = Modifier.align(Alignment.Start),
                            ) {
                                Text(stringResource(R.string.memory_stale_action))
                            }
                        }
                    }
                }
            }

            // "Stored on this phone" section
            item(key = "stored_section") {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = stringResource(R.string.memory_stored_section),
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 8.dp, start = 4.dp),
                    )
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        // Text index
                        Surface(
                            shape = groupItemShape(0, 2),
                            color = MaterialTheme.colorScheme.surfaceContainerLow,
                            modifier = Modifier.fillMaxWidth().defaultMinSize(minHeight = 56.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(16.dp),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ms_match_case),
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(PaIconSize.Standard),
                                )
                                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        text = stringResource(R.string.memory_text_index_title),
                                        style = MaterialTheme.typography.titleMedium,
                                        fontWeight = FontWeight.Medium,
                                        color = MaterialTheme.colorScheme.onSurface,
                                    )
                                    Text(
                                        text = "Keyword search over stored notes",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                        // Meaning index
                        Surface(
                            shape = groupItemShape(1, 2),
                            color = MaterialTheme.colorScheme.surfaceContainerLow,
                            modifier = Modifier.fillMaxWidth().defaultMinSize(minHeight = 56.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(16.dp),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ms_scatter_plot),
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(PaIconSize.Standard),
                                )
                                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        text = stringResource(R.string.memory_meaning_index_title),
                                        style = MaterialTheme.typography.titleMedium,
                                        fontWeight = FontWeight.Medium,
                                        color = MaterialTheme.colorScheme.onSurface,
                                    )
                                    Text(
                                        text = "Index statistics unavailable",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Note detail preview (when selected)
            uiState.openNote?.let { note ->
                item(key = "selected_note_card") {
                    Card(
                        shape = RoundedCornerShape(20.dp),
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = note.title,
                                    style = MaterialTheme.typography.titleLarge,
                                    fontWeight = FontWeight.SemiBold,
                                    color = MaterialTheme.colorScheme.onSurface,
                                    modifier = Modifier.weight(1f),
                                )
                                IconButton(onClick = onClearSelection) {
                                    Icon(
                                        painter = painterResource(R.drawable.ms_close),
                                        contentDescription = "Close preview",
                                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            Text(
                                text = note.body,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            FlowRow(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.End,
                            ) {
                                TextButton(onClick = { onEditNote(note) }) {
                                    Text("Edit")
                                }
                                Spacer(Modifier.width(8.dp))
                                if (armedNoteId == note.id) {
                                    TextButton(onClick = { armedNoteId = null }) { Text("Cancel") }
                                }
                                Button(
                                    onClick = {
                                        if (armedNoteId == note.id) { armedNoteId = null; onDelete(note.id) }
                                        else armedNoteId = note.id
                                    },
                                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
                                ) {
                                    Text(if (armedNoteId == note.id) "Confirm delete" else "Delete")
                                }
                            }
                        }
                    }
                }
            }
        }

        // Extended FAB: "New note" at bottom right
        val newNoteLabel = stringResource(R.string.memory_new_note)
        ExtendedFloatingActionButton(
            onClick = onNewNote,
            icon = {
                Icon(
                    painter = painterResource(R.drawable.ms_add),
                    contentDescription = null,
                    modifier = Modifier.size(PaIconSize.Standard),
                )
            },
            text = {
                Text(
                    text = stringResource(R.string.memory_new_note),
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            containerColor = MaterialTheme.colorScheme.primaryContainer,
            contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
            shape = RoundedCornerShape(16.dp),
            modifier = Modifier
                .align(Alignment.BottomEnd)
                .padding(end = 16.dp, bottom = 16.dp)
                // The extended FAB's label does not reach the accessibility tree on its own.
                .semantics { contentDescription = newNoteLabel },
        )
    }

    // Editor dialog
    if (uiState.isEditorOpen) {
        NoteEditorDialog(
            uiState = uiState,
            onDismiss = onDismissEditor,
            onSave = onSave,
        )
    }
}
