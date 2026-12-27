package com.pocketagents.ui.backup

import androidx.activity.compose.rememberLauncherForActivityResult
import com.pocketagents.ui.theme.PaIconSize
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.ExperimentalMaterial3Api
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.components.PaSwitchItem
import com.pocketagents.ui.components.SectionHeader
import com.pocketagents.ui.components.WavyProgress
import com.pocketagents.ui.theme.LocalPaColors
import java.text.DateFormat
import java.util.Date

/** Settings pages handled here; the Settings screen routes these ids to [BackupPages]. */
val BACKUP_PAGES = setOf("backup", "backup-export", "backup-pick-projects", "backup-pick-agents", "backup-import")

fun backupTitle(page: String): String = when (page) {
    "backup-export" -> "Export backup"
    "backup-pick-projects" -> "Projects"
    "backup-pick-agents" -> "Agents"
    "backup-import" -> "Import backup"
    else -> "Backup & restore"
}

/** Where Back goes from each page. */
fun backupParent(page: String): String? = when (page) {
    "backup-export", "backup-import" -> "backup"
    "backup-pick-projects", "backup-pick-agents" -> "backup-export"
    else -> null
}

private fun day(ms: Long): String = DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(ms))

@Composable
fun ColumnScope.BackupPages(page: String, state: BackupUiState, vm: BackupViewModel, onOpen: (String) -> Unit) {
    state.message?.let { msg ->
        Text(msg, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(bottom = 12.dp).semantics { liveRegion = LiveRegionMode.Polite })
    }
    if (state.connection == "disconnected") {
        Card(error = true) {
            Text("Your agents are starting. Try again in a moment.", style = MaterialTheme.typography.bodyMedium)
            Row { Spacer(Modifier.weight(1f)); PaButton("Retry", onClick = vm::connect, kind = PaButtonKind.TEXT) }
        }
    }
    when (page) {
        "backup-export" -> ExportPage(state, vm, onOpen)
        "backup-pick-projects" -> PickPage("projects", state, vm)
        "backup-pick-agents" -> PickPage("agents", state, vm)
        "backup-import" -> ImportPage(state, vm, onDone = { vm.closeImport(); onOpen("backup") })
        else -> BackupHome(state, vm, onOpen)
    }
}

@Composable
private fun Card(error: Boolean = false, ask: Boolean = false, content: @Composable ColumnScope.() -> Unit) {
    val colors = when {
        error -> MaterialTheme.colorScheme.errorContainer to MaterialTheme.colorScheme.onErrorContainer
        ask -> LocalPaColors.current.askContainer to LocalPaColors.current.onAskContainer
        else -> MaterialTheme.colorScheme.surfaceContainerLow to MaterialTheme.colorScheme.onSurface
    }
    Column(
        Modifier.fillMaxWidth().padding(bottom = 12.dp).background(colors.first, RoundedCornerShape(12.dp)).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        androidx.compose.runtime.CompositionLocalProvider(androidx.compose.material3.LocalContentColor provides colors.second) { content() }
    }
}

@Composable
private fun Head(icon: Int, text: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(painterResource(icon), contentDescription = null, modifier = Modifier.size(PaIconSize.Button))
        Text(text, style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold))
    }
}

@Composable
private fun Note(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(vertical = 8.dp, horizontal = 4.dp))
}

@Composable
private fun icon(id: Int): @Composable () -> Unit = { Icon(painterResource(id), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) }

private fun sectionIcon(id: String): Int = when (id) {
    "agents" -> R.drawable.ms_psychology
    "settings" -> R.drawable.ms_tune
    "providers" -> R.drawable.ms_key_off
    "skills" -> R.drawable.ms_extension
    "mcp" -> R.drawable.ms_hub
    "budgets" -> R.drawable.ms_paid
    "projects" -> R.drawable.ms_folder
    "schedules" -> R.drawable.ms_schedule
    "chats" -> R.drawable.ms_chat
    "memory" -> R.drawable.ms_neurology
    "appPrefs" -> R.drawable.ms_dark_mode
    else -> R.drawable.ms_key
}

@Composable
private fun BackupHome(state: BackupUiState, vm: BackupViewModel, onOpen: (String) -> Unit) {
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) { vm.startImport(uri); onOpen("backup-import") }
    }
    Note("One file holds your agents, projects and settings. Keys stay out unless you add them with a passphrase.")
    state.undoUntil?.let { until ->
        Card {
            Head(R.drawable.ms_undo, "Undo restore")
            Text("The workspace from before the last restore is kept on this phone until ${day(until)}.", style = MaterialTheme.typography.bodyMedium)
            Row { Spacer(Modifier.weight(1f)); PaButton(if (state.undoing) "Restoring…" else "Undo restore", onClick = vm::undo, kind = PaButtonKind.TONAL, enabled = !state.busy) }
        }
    }
    PaListGroup {
        PaListItem(headline = "Export backup", supporting = "Save a .zip file you can keep or move", leading = icon(R.drawable.ms_download),
            trailing = icon(R.drawable.ms_chevron_right), index = 0, count = 2, onClick = { vm.resetExport(); onOpen("backup-export") }, enabled = !state.busy)
        PaListItem(headline = "Import backup", supporting = "Add to this phone or replace everything", leading = icon(R.drawable.ms_upload),
            trailing = icon(R.drawable.ms_chevron_right), index = 1, count = 2, enabled = !state.busy && state.connection == "connected",
            onClick = { picker.launch(arrayOf("application/zip", "application/x-zip-compressed", "application/octet-stream")) })
    }
    Note("Never in a backup: approvals, git sign-ins, paired computers and Android permissions. After a restore the app lists what to set up again.")
}

@Composable
private fun Progress(title: String, progress: Pair<Int, Int>?, onCancel: (() -> Unit)?) {
    Card {
        Text(title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        progress?.takeIf { it.second > 0 }?.let { Text("${it.first} of ${it.second} files", style = MaterialTheme.typography.bodySmall) }
        Spacer(Modifier.height(8.dp))
        WavyProgress(Modifier.fillMaxWidth())
        if (onCancel != null) Row { Spacer(Modifier.weight(1f)); PaButton("Cancel", onClick = onCancel, kind = PaButtonKind.TEXT) }
    }
}

@Composable
private fun ExportPage(state: BackupUiState, vm: BackupViewModel, onOpen: (String) -> Unit) {
    // Passphrases live only in this composition (never in saved state) and are cleared after use.
    var pass1 by remember { mutableStateOf("") }
    var pass2 by remember { mutableStateOf("") }
    var passError by remember { mutableStateOf<String?>(null) }
    val saver = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
        if (uri != null) vm.export(uri, if (state.includeKeys) pass1 else null)
        pass1 = ""; pass2 = ""
    }
    when (val phase = state.export) {
        is ExportPhase.Running, is ExportPhase.Copying -> { Progress("Exporting…", state.progress, onCancel = if (phase is ExportPhase.Running) vm::cancelExport else null); return }
        is ExportPhase.Done -> {
            Card {
                Head(R.drawable.ms_check_circle, "Saved")
                Text("Saved ${formatBytes(phase.bytes)} to ${phase.savedAs}", style = MaterialTheme.typography.bodyMedium)
                Text(if (phase.withKeys) "Keys are inside, encrypted with your passphrase." else "No keys inside. Safe to share.", style = MaterialTheme.typography.bodySmall)
                Row { Spacer(Modifier.weight(1f)); PaButton("Done", onClick = { vm.resetExport(); onOpen("backup") }, kind = PaButtonKind.TEXT) }
            }
            return
        }
        is ExportPhase.Failed -> Card(error = true) { Text(phase.message, style = MaterialTheme.typography.bodyMedium) }
        else -> Unit
    }
    val est = state.estimate
    SectionHeader("What goes in")
    PaListGroup {
        BACKUP_SECTIONS.forEachIndexed { i, id ->
            val on = state.sections[id] == true
            val pickKind = when (id) { "projects" -> "projects"; "agents" -> "agents"; else -> null }
            val items = if (pickKind == "projects") est?.projects else if (pickKind == "agents") est?.agents else null
            val picked = if (pickKind == "projects") state.pickedProjects else state.pickedAgents
            val sub = buildList {
                if (items != null) add(if (picked == null) "All ${items.size}" else "${picked.size} of ${items.size}")
                else est?.counts?.get(id)?.let { add("$it") }
                val bytes = if (pickKind == "projects" && picked != null) picked.sumOf { est?.projectBytes?.get(it) ?: 0L } else est?.bytes?.get(id)
                bytes?.let { add(formatBytes(it)) }
                sectionNote(id)?.let { add(it) }
            }.joinToString(" · ")
            PaListItem(
                headline = sectionLabel(id), supporting = sub.ifBlank { null }, leading = icon(sectionIcon(id)), index = i, count = BACKUP_SECTIONS.size,
                onClick = if (pickKind != null && on && !items.isNullOrEmpty()) ({ onOpen("backup-pick-$pickKind") }) else ({ vm.setSection(id, !on) }),
                trailing = { Switch(checked = on, onCheckedChange = { vm.setSection(id, it) }) },
            )
        }
    }
    SectionHeader("Keys")
    PaListGroup {
        PaSwitchItem(headline = "Include keys", supporting = "Provider keys, web search keys and MCP tokens", checked = state.includeKeys,
            onToggle = { vm.setIncludeKeys(it); passError = null }, index = 0, count = 1)
    }
    if (state.includeKeys) {
        Spacer(Modifier.height(12.dp))
        Card(ask = true) {
            Head(R.drawable.ms_shield, "Anyone with this file and passphrase can use your keys.")
            OutlinedTextField(value = pass1, onValueChange = { pass1 = it; passError = null }, label = { Text("Passphrase") }, singleLine = true,
                visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password), modifier = Modifier.fillMaxWidth())
            OutlinedTextField(value = pass2, onValueChange = { pass2 = it; passError = null }, label = { Text("Type it again") }, singleLine = true,
                visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password), modifier = Modifier.fillMaxWidth())
            Text(passError ?: strength(pass1), style = MaterialTheme.typography.bodySmall, color = if (passError != null) MaterialTheme.colorScheme.error else Color.Unspecified)
        }
    }
    val total = est?.let { e -> BACKUP_SECTIONS.filter { state.sections[it] == true }.sumOf { id ->
        if (id == "projects" && state.pickedProjects != null) state.pickedProjects.sumOf { e.projectBytes[it] ?: 0L } else e.bytes[id] ?: 0L } }
    Note(buildString {
        if (total != null) append("About ${formatBytes(total)}. ")
        append("Chats and memory are off unless you turn them on.")
    })
    Row { Spacer(Modifier.weight(1f))
        PaButton("Export", leadingIcon = { Icon(painterResource(R.drawable.ms_download), null, Modifier.size(PaIconSize.Inline)) }, enabled = state.connection == "connected", onClick = {
            val err = vm.checkExportPassphrase(pass1, pass2)
            if (err != null) passError = err else saver.launch(vm.suggestedFileName())
        })
    }
}

/** Plain strength hint, no meter: long passphrases of unrelated words are what matters. */
internal fun strength(p: String): String {
    val n = p.codePointCount(0, p.length)
    return when {
        n == 0 -> "At least 10 characters. Use a few unrelated words; it can't be recovered."
        n < 10 -> "Too short: ${10 - n} more character${if (10 - n == 1) "" else "s"}."
        n < 16 || p.split(' ').filter { it.isNotBlank() }.size < 3 -> "OK. Longer is stronger: three or more unrelated words."
        else -> "Strong."
    }
}

@Composable
private fun PickPage(kind: String, state: BackupUiState, vm: BackupViewModel) {
    val items = (if (kind == "projects") state.estimate?.projects else state.estimate?.agents).orEmpty()
    val picked = (if (kind == "projects") state.pickedProjects else state.pickedAgents) ?: items.map { it.id }.toSet()
    Note(if (kind == "projects") "A project brings its files, chats, memory and schedules." else "An agent brings its skills, MCP servers and budgets.")
    PaListGroup {
        items.forEachIndexed { i, item ->
            PaSwitchItem(headline = item.name, supporting = item.detail, checked = item.id in picked, onToggle = { vm.togglePick(kind, item.id) }, index = i, count = items.size)
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ImportPage(state: BackupUiState, vm: BackupViewModel, onDone: () -> Unit) {
    var passphrase by remember { mutableStateOf("") }
    var confirmReplace by remember { mutableStateOf(false) }
    val fileName = state.importFileName ?: "the backup"
    when (val phase = state.import) {
        ImportPhase.Idle -> { Note("Pick a backup from Backup & restore."); return }
        ImportPhase.Copying, ImportPhase.Checking -> {
            Card { Head(R.drawable.ms_progress_activity, "Checking…"); Text("$fileName. Nothing changes until you tap Import.", style = MaterialTheme.typography.bodySmall) }
            return
        }
        ImportPhase.Running -> { Progress(if (state.mode == "replace") "Replacing…" else "Importing…", state.progress, onCancel = null); return }
        is ImportPhase.Failed -> {
            Card(error = true) { Head(R.drawable.ms_error, "This backup can't be imported"); Text(phase.message, style = MaterialTheme.typography.bodyMedium) }
            Row { Spacer(Modifier.weight(1f)); PaButton("Close", onClick = onDone, kind = PaButtonKind.TEXT) }
            return
        }
        is ImportPhase.Done -> { ImportDone(phase.summary, onDone); return }
        is ImportPhase.Preview -> {
            val p = phase.preview
            Card {
                Head(R.drawable.ms_description, fileName)
                Text("Made by PocketAgents ${p.appVersion} · ${p.createdAt.take(16).replace('T', ' ')} · ${formatBytes(p.totalBytes)}", style = MaterialTheme.typography.bodySmall)
            }
            SectionHeader("What to import")
            PaListGroup {
                p.sections.forEachIndexed { i, (id, n) ->
                    PaSwitchItem(headline = sectionLabel(id), supporting = "$n", checked = id !in state.importOff, onToggle = { vm.setImportSection(id, it) }, index = i, count = p.sections.size)
                }
            }
            if (p.warnings.isNotEmpty()) {
                SectionHeader("Before you import")
                Card { p.warnings.filter { state.mode == "merge" || !it.contains("Name (2)") }.forEach { w ->
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { Icon(painterResource(R.drawable.ms_info), null, Modifier.size(PaIconSize.Inline)); Text(w, style = MaterialTheme.typography.bodySmall) }
                } }
            }
            if (p.keysPresent && !state.skipKeys) {
                SectionHeader("Keys")
                OutlinedTextField(value = passphrase, onValueChange = { passphrase = it }, label = { Text(if (p.keyCount == 1) "Passphrase for 1 key" else "Passphrase for ${p.keyCount} keys") }, singleLine = true,
                    isError = state.passphraseError != null, supportingText = state.passphraseError?.let { { Text(it) } },
                    visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password), modifier = Modifier.fillMaxWidth())
                PaButton("Skip keys", onClick = { passphrase = ""; vm.skipKeys() }, kind = PaButtonKind.TEXT)
            } else if (p.keysPresent) {
                Note("Keys skipped. Add them later in Settings › Models.")
            }
            SectionHeader("How")
            SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                listOf("merge" to "Merge", "replace" to "Replace everything").forEachIndexed { i, (id, label) ->
                    SegmentedButton(selected = state.mode == id, onClick = { vm.setMode(id) }, shape = SegmentedButtonDefaults.itemShape(i, 2)) { Text(label) }
                }
            }
            Note(if (state.mode == "merge") "Adds what is new. Nothing on this phone is changed or removed." else "Removes the agents, projects and settings on this phone first. You can undo it for 7 days.")
            if (state.mode == "merge") PaListGroup {
                PaSwitchItem(headline = "Use settings from the backup", supporting = "Model groups, app settings and preferences", checked = state.useSettings, onToggle = vm::setUseSettings, index = 0, count = 1)
            }
            Spacer(Modifier.height(12.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Spacer(Modifier.weight(1f))
                PaButton("Cancel", onClick = onDone, kind = PaButtonKind.TEXT)
                PaButton(if (state.mode == "replace") "Replace everything" else "Import", kind = if (state.mode == "replace") PaButtonKind.DANGER else PaButtonKind.FILLED,
                    enabled = state.connection == "connected", onClick = {
                        if (state.mode == "replace") confirmReplace = true else { vm.applyImport(passphrase.takeIf { it.isNotEmpty() }); passphrase = "" }
                    })
            }
        }
    }
    if (confirmReplace) AlertDialog(
        onDismissRequest = { confirmReplace = false },
        title = { Text("Replace everything?") },
        text = { Text("Replaces all agents, projects and settings on this phone. A backup of the current workspace is kept for 7 days.") },
        confirmButton = { TextButton(onClick = { confirmReplace = false; vm.applyImport(passphrase.takeIf { it.isNotEmpty() }); passphrase = "" }) { Text("Replace", color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(onClick = { confirmReplace = false }) { Text("Cancel") } },
    )
}

@Composable
private fun ImportDone(s: ImportSummaryUi, onDone: () -> Unit) {
    Card {
        Head(R.drawable.ms_check_circle, if (s.mode == "replace") "Workspace replaced" else "Imported")
        val added = addedLine(s.added)
        Text(if (added.isBlank()) "Nothing new to add." else "Added $added.", style = MaterialTheme.typography.bodyMedium)
        if (s.keysImported.isNotEmpty()) Text("Keys: ${s.keysImported.joinToString(", ")}", style = MaterialTheme.typography.bodySmall)
        s.renamed.forEach { Text(it, style = MaterialTheme.typography.bodySmall) }
        s.undoUntil?.let { Text("You can undo this in Backup & restore until ${day(it)}.", style = MaterialTheme.typography.bodySmall) }
    }
    if (s.todo.isNotEmpty()) {
        SectionHeader("Set up again")
        PaListGroup {
            s.todo.forEachIndexed { i, t ->
                PaListItem(headline = t.text, index = i, count = s.todo.size,
                    leading = { Icon(painterResource(R.drawable.ms_info), null, tint = LocalPaColors.current.ask) })
            }
        }
    }
    s.warnings.forEach { Note(it) }
    Row { Spacer(Modifier.weight(1f)); PaButton("Done", onClick = onDone) }
}
