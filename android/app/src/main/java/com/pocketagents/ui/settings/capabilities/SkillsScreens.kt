package com.pocketagents.ui.settings.capabilities

import androidx.compose.foundation.horizontalScroll
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.components.EmptyState
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.components.WavyProgress
import java.text.DateFormat
import java.util.Date

// ================================================================ Skills tab

@Composable
fun SkillsTabContent(
    state: CapabilitiesUiState,
    onAdd: () -> Unit,
    onOpen: (String) -> Unit,
    onToggle: (String, Boolean) -> Unit,
    onRetry: () -> Unit,
    onDismissMessage: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var query by rememberSaveable { mutableStateOf("") }
    var filter by rememberSaveable { mutableStateOf("all") }
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        CapConnectionStrip(state.connection, onRetry, "skills")
        CapMessage(state.skillsNotice, state.skillsError, onDismissMessage)
        when {
            !state.skillsLoaded && state.connected -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(8.dp)) {
                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                Text("Loading skills…", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            state.skillsLoaded && state.skills.isEmpty() -> EmptyState(
                title = "No skills yet",
                body = "A skill is a SKILL.md instruction pack an agent can follow. Add one from GitHub or paste your own.",
                action = { PaButton("Add skill", onAdd, enabled = state.connected, leadingIcon = { AddIcon() }) },
            )
            state.skills.isNotEmpty() -> {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(
                        "${plural(state.skills.size, "skill")}, ${state.skills.count { it.enabled }} on",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                    )
                    PaButton("Add skill", onAdd, kind = PaButtonKind.TONAL, enabled = state.connected, leadingIcon = { AddIcon() })
                }
                if (state.skills.size > 4) {
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                        placeholder = { Text("Search skills") },
                        leadingIcon = { Icon(painterResource(R.drawable.ms_search), contentDescription = null) },
                        shape = RoundedCornerShape(28.dp),
                    )
                }
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("all" to "All ${state.skills.size}", "on" to "On ${state.skills.count { it.enabled }}", "off" to "Off ${state.skills.count { !it.enabled }}").forEach { (id, label) ->
                        FilterChip(selected = filter == id, onClick = { filter = id }, label = { Text(label) })
                    }
                }
                val q = query.trim().lowercase()
                val rows = state.skills
                    .filter { when (filter) { "on" -> it.enabled; "off" -> !it.enabled; else -> true } }
                    .filter { q.isEmpty() || it.name.lowercase().contains(q) || it.description.lowercase().contains(q) }
                if (rows.isEmpty()) {
                    EmptyState(title = "No skills match", body = "Try another word or filter.")
                } else {
                    PaListGroup {
                        rows.forEachIndexed { index, skill ->
                            SkillRow(skill, index, rows.size, busy = skill.id in state.skillBusy, connected = state.connected, onOpen = { onOpen(skill.id) }, onToggle = { onToggle(skill.id, it) })
                        }
                    }
                }
            }
        }
        if (state.skillsLoaded || state.skills.isNotEmpty()) {
            CapNote("A skill adds instructions to an agent. Scripts inside a skill never run on the phone.")
        }
    }
}

@Composable
private fun SkillRow(skill: SkillRowUi, index: Int, count: Int, busy: Boolean, connected: Boolean, onOpen: () -> Unit, onToggle: (Boolean) -> Unit) {
    val meta = buildList {
        add(skill.sourceLabel)
        if (skill.version > 0) add("v${skill.version}")
        add(plural(skill.agentCount, "agent"))
    }.joinToString(" · ")
    PaListItem(
        headline = skill.name,
        supporting = skill.description,
        meta = meta,
        index = index,
        count = count,
        onClick = onOpen,
        leading = {
            Icon(
                painterResource(R.drawable.ms_extension),
                contentDescription = null,
                tint = if (skill.enabled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        },
        trailing = {
            Switch(
                checked = skill.enabled,
                onCheckedChange = onToggle,
                enabled = connected && !busy,
                modifier = Modifier.semantics { contentDescription = "${skill.name} on" },
            )
        },
    )
}

@Composable
private fun AddIcon() {
    Icon(painterResource(R.drawable.ms_add), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
    Spacer(Modifier.width(8.dp))
}

// ================================================================ Add skill

/** Pushed page body (the Settings subpage container scrolls it). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SkillAddPage(
    state: CapabilitiesUiState,
    onResolveLink: (String) -> Unit,
    onResolvePaste: (String) -> Unit,
    onTogglePick: (String) -> Unit,
    onToggleAgent: (String) -> Unit,
    onInstall: () -> Unit,
    onBackToLink: () -> Unit,
    onRetry: () -> Unit,
) {
    val add = state.skillAdd
    var link by rememberSaveable { mutableStateOf("") }
    var pasteOpen by rememberSaveable { mutableStateOf(false) }
    var paste by rememberSaveable { mutableStateOf("") }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        CapConnectionStrip(state.connection, onRetry, "skills")
        val preview = add.preview
        if (preview != null && (add.phase == SkillAddPhase.PREVIEW || add.phase == SkillAddPhase.INSTALLING)) {
            SkillPreview(state, preview, onTogglePick, onToggleAgent, onInstall, onBackToLink)
            return@Column
        }

        val resolving = add.phase == SkillAddPhase.RESOLVING
        Text("Link to a skill", style = MaterialTheme.typography.titleSmall)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = link,
                onValueChange = { link = it },
                modifier = Modifier.weight(1f),
                singleLine = true,
                enabled = !resolving,
                placeholder = { Text("owner/repo or github.com/…") },
                isError = add.error != null && !pasteOpen,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Search, autoCorrectEnabled = false, capitalization = KeyboardCapitalization.None),
                keyboardActions = KeyboardActions(onSearch = { onResolveLink(link) }),
            )
            PaButton(if (resolving && !pasteOpen) "Finding…" else "Find", { onResolveLink(link) }, enabled = !resolving && state.connected, height = 48.dp)
        }
        if (add.error != null && !pasteOpen) CapFieldError(add.error)
        else CapNote("GitHub owner/repo, a repo or folder link (add @branch to pin), skills.sh, ClawHub or a raw SKILL.md link.")
        if (resolving) {
            WavyProgress(Modifier.fillMaxWidth())
            Text("Finding skills…", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }

        CapSection("Examples")
        PaListGroup {
            val examples = listOf(
                "anthropics/skills" to "Anthropic's public skills",
                "anthropics/skills/skills/pdf" to "One skill from a folder",
            )
            examples.forEachIndexed { i, (value, label) ->
                PaListItem(
                    headline = value,
                    supporting = label,
                    index = i,
                    count = examples.size,
                    enabled = !resolving,
                    onClick = { link = value; pasteOpen = false; onResolveLink(value) },
                    leading = { Icon(painterResource(R.drawable.ms_travel_explore), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                )
            }
        }

        CapSection("No link?")
        if (!pasteOpen) {
            PaListGroup {
                PaListItem(
                    headline = "Paste SKILL.md",
                    supporting = "Write or paste a skill by hand",
                    index = 0,
                    count = 1,
                    onClick = { pasteOpen = true },
                    leading = { Icon(painterResource(R.drawable.ms_description), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                )
            }
        } else {
            OutlinedTextField(
                value = paste,
                onValueChange = { paste = it },
                modifier = Modifier.fillMaxWidth().heightIn(min = 160.dp),
                enabled = !resolving,
                label = { Text("SKILL.md text") },
                placeholder = { Text("---\nname: my-skill\ndescription: What it does\n---\nInstructions…") },
                textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                isError = add.error != null,
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, capitalization = KeyboardCapitalization.None),
            )
            if (add.error != null) CapFieldError(add.error)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End), modifier = Modifier.fillMaxWidth()) {
                TextButton(onClick = { pasteOpen = false }, enabled = !resolving) { Text("Cancel") }
                PaButton(if (resolving) "Checking…" else "Check", { onResolvePaste(paste) }, enabled = !resolving && state.connected)
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SkillPreview(
    state: CapabilitiesUiState,
    preview: SkillPreviewUi,
    onTogglePick: (String) -> Unit,
    onToggleAgent: (String) -> Unit,
    onInstall: () -> Unit,
    onBack: () -> Unit,
) {
    val add = state.skillAdd
    val installing = add.phase == SkillAddPhase.INSTALLING
    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHigh, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val n = preview.items.size
            Text(if (n == 1) "1 skill found" else "$n skills found", style = MaterialTheme.typography.titleMedium)
            Text(
                if (preview.items.count { it.selectable } > 1) "Pick the ones to install." else "Check it before you install.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                CapTag(skillSourceLabel(if (preview.source == "paste") "paste" else preview.source))
                if (preview.source != "paste" && preview.ref.isNotBlank()) CapTag(preview.ref, mono = true)
                preview.sha?.let { CapTag("Pinned to ${it.take(7)}", mono = true) }
            }
        }
    }

    PaListGroup {
        preview.items.forEachIndexed { index, item ->
            val picked = item.name in add.picks
            PaListItem(
                headline = item.name.ifBlank { "Unnamed skill" },
                supporting = item.description.takeIf { it.isNotBlank() && it != ">" && it != "|" },
                meta = when {
                    item.installed -> "Already installed"
                    item.valid -> "Valid SKILL.md${item.version?.let { " · $it" } ?: ""}"
                    else -> skillErrorMessage(item.error)
                },
                index = index,
                count = preview.items.size,
                modifier = if (item.selectable) Modifier.toggleable(value = picked, enabled = !installing, role = Role.Checkbox, onValueChange = { onTogglePick(item.name) }) else Modifier,
                leading = {
                    if (item.selectable) Checkbox(checked = picked, onCheckedChange = null, enabled = !installing)
                    else Icon(
                        painterResource(if (item.installed) R.drawable.ms_check_circle else R.drawable.ms_error),
                        contentDescription = null,
                        tint = if (item.installed) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(12.dp),
                    )
                },
                trailing = null,
            )
            if (item.requiredTools.isNotEmpty() || item.hasScripts) {
                Column(Modifier.fillMaxWidth().padding(start = 72.dp, end = 16.dp, bottom = 8.dp)) {
                    item.requiredTools.forEach { CapCheckLine(CheckKind.WARN, "Needs $it") }
                    if (item.hasScripts) CapCheckLine(CheckKind.INFO, "Has a scripts folder. It is ignored and never runs.")
                }
            }
        }
    }

    CapSection("Give it to")
    AgentChips(state.agents, add.agentIds, onToggleAgent, enabled = !installing)
    CapNote("You can attach it to agents later from the skill's page.")

    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.tertiaryContainer, modifier = Modifier.fillMaxWidth()) {
        Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Icon(painterResource(R.drawable.ms_shield), contentDescription = null, tint = MaterialTheme.colorScheme.onTertiaryContainer)
            Text(
                "A skill's text becomes part of the agent's instructions. Install only from sources you trust.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onTertiaryContainer,
            )
        }
    }

    add.error?.let { CapFieldError(it) }
    if (installing) WavyProgress(Modifier.fillMaxWidth())
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End), modifier = Modifier.fillMaxWidth()) {
        TextButton(onClick = onBack, enabled = !installing) { Text("Back") }
        val n = add.picks.size
        PaButton(
            when {
                installing -> "Installing…"
                n > 1 -> "Install $n"
                else -> "Install"
            },
            onInstall,
            enabled = n > 0 && !installing && state.connected,
        )
    }
}

// ================================================================ Skill detail

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SkillDetailPage(
    state: CapabilitiesUiState,
    skillId: String,
    onToggle: (Boolean) -> Unit,
    onToggleAgent: (String, Boolean) -> Unit,
    onCheckUpdate: () -> Unit,
    onUpdate: () -> Unit,
    onRollback: (Int) -> Unit,
    onDelete: () -> Unit,
    onDismissMessage: () -> Unit,
    onRetry: () -> Unit,
) {
    val row = state.skill(skillId)
    val detail = state.skillDetail?.takeIf { it.id == skillId }
    var showMd by rememberSaveable { mutableStateOf(false) }
    var confirmDelete by rememberSaveable { mutableStateOf(false) }
    var confirmRollback by rememberSaveable { mutableStateOf<Int?>(null) }
    val busy = skillId in state.skillBusy
    val canAct = state.connected && !busy

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        CapConnectionStrip(state.connection, onRetry, "skills")
        CapMessage(state.skillsNotice, state.skillsError, onDismissMessage)
        if (row == null && detail == null) {
            if (state.skillDetailLoading) CircularProgressIndicator(Modifier.size(24.dp))
            else EmptyState(title = "Skill removed", body = "This skill is no longer installed.")
            return@Column
        }
        val name = detail?.name ?: row!!.name
        val enabled = row?.enabled ?: detail!!.enabled
        val source = detail?.source ?: row!!.source
        val version = detail?.version ?: row?.version ?: 0
        val madeBy = detail?.madeBy ?: row?.madeBy
        val byAgent = madeBy != null || source.startsWith("agent:")

        Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHigh, modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(name, style = MaterialTheme.typography.titleLarge.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold))
                Text(detail?.description ?: row?.description.orEmpty(), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    CapTag(skillSourceLabel(source, madeBy))
                    if (version > 0) CapTag("Version $version")
                    (detail?.sourceRef ?: row?.sourceRef)?.takeIf { source != "paste" }?.let { CapTag(it, mono = true) }
                }
            }
        }

        PaListGroup {
            PaListItem(
                headline = "Turned on",
                supporting = "Off hides it from every agent",
                index = 0,
                count = 1,
                onClick = if (canAct) { { onToggle(!enabled) } } else null,
                trailing = { Switch(checked = enabled, onCheckedChange = onToggle, enabled = canAct, modifier = Modifier.semantics { contentDescription = "$name on" }) },
            )
        }

        val users = detail?.agentIds.orEmpty()
        CapSection("Used by ${plural(users.size, "agent")}")
        if (detail == null) CapNote("Loading…")
        else AgentChips(state.agents, users, { id -> onToggleAgent(id, id !in users) }, enabled = state.connected)
        if (!enabled && users.isNotEmpty()) CapNote("Turned off, so these agents can't use it until you turn it on.")

        val needs = row?.requiredTools.orEmpty()
        CapSection("Needs")
        if (needs.isEmpty()) CapCheckLine(CheckKind.OK, "No tools needed. Instructions only.")
        else needs.forEach { CapCheckLine(CheckKind.WARN, "Uses $it. Turn it on for agents that use this skill.") }

        CapSection("Source")
        PaListGroup {
            PaListItem(
                headline = when {
                    byAgent -> "Written by ${madeBy ?: "an agent"}"
                    source == "paste" -> "Pasted by you"
                    else -> source
                },
                supporting = when {
                    byAgent -> "Text only; nothing in it runs. You approved it. Undo in Changes made by agents."
                    source == "paste" -> "No source to update from"
                    else -> "Pinned to version $version"
                },
                index = 0,
                count = 1,
                leading = { Icon(painterResource(R.drawable.ms_add_link), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
            )
        }
        if (source != "paste" && source != "builtin" && !byAgent) {
            val upd = state.skillUpdates[skillId]
            when {
                upd?.checking == true -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    Text("Checking for updates…", style = MaterialTheme.typography.bodyMedium)
                }
                upd?.updating == true -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    Text("Updating…", style = MaterialTheme.typography.bodyMedium)
                }
                upd?.updateAvailable == true -> PaButton(
                    "Update to ${upd.latest ?: "latest"}",
                    onUpdate,
                    enabled = canAct,
                    leadingIcon = { Icon(painterResource(R.drawable.ms_system_update_alt), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline)); Spacer(Modifier.width(8.dp)) },
                )
                else -> {
                    if (upd != null && upd.error == null) CapCheckLine(CheckKind.OK, "Up to date")
                    PaButton("Check for updates", onCheckUpdate, kind = PaButtonKind.TONAL, enabled = canAct)
                }
            }
            upd?.error?.let { CapFieldError(it) }
        }

        CapSection("Instructions")
        TextButton(onClick = { showMd = !showMd }, enabled = detail != null) {
            Icon(painterResource(R.drawable.ms_description), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
            Spacer(Modifier.width(8.dp))
            Text(if (showMd) "Hide SKILL.md" else "Show SKILL.md")
        }
        if (showMd && detail != null) {
            Surface(shape = RoundedCornerShape(12.dp), color = MaterialTheme.colorScheme.surfaceContainerLowest, modifier = Modifier.fillMaxWidth()) {
                Text(
                    detail.content.take(20_000),
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    modifier = Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()).padding(12.dp),
                )
            }
        }

        val versions = detail?.versions.orEmpty()
        if (versions.isNotEmpty()) {
            CapSection("Versions")
            PaListGroup {
                versions.forEachIndexed { i, v ->
                    val current = i == 0
                    PaListItem(
                        headline = "Version ${v.version}",
                        supporting = buildList {
                            if (current) add("Current")
                            if (v.createdAt > 0) add(DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(v.createdAt)))
                        }.joinToString(" · "),
                        meta = v.sha?.let { "Pinned ${it.take(7)}" },
                        index = i,
                        count = versions.size,
                        trailing = if (current) null else { { TextButton(onClick = { confirmRollback = v.version }, enabled = canAct) { Text("Roll back") } } },
                    )
                }
            }
            CapNote("Rolling back copies that version on top, so nothing is lost.")
        }

        Spacer(Modifier.size(8.dp))
        PaButton("Remove skill", { confirmDelete = true }, kind = PaButtonKind.DANGER_OUTLINED, enabled = canAct)
    }

    if (confirmDelete) {
        val n = state.skillDetail?.takeIf { it.id == skillId }?.agentIds?.size ?: row?.agentCount ?: 0
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Remove ${row?.name ?: "skill"}?") },
            text = { Text(if (n > 0) "It is detached from ${plural(n, "agent")} and every version is deleted." else "Every version is deleted.") },
            confirmButton = {
                TextButton(onClick = { confirmDelete = false; onDelete() }, colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error)) {
                    Text(if (n > 0) "Remove from ${plural(n, "agent")}" else "Remove")
                }
            },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Keep") } },
        )
    }
    confirmRollback?.let { v ->
        AlertDialog(
            onDismissRequest = { confirmRollback = null },
            title = { Text("Roll back to version $v?") },
            text = { Text("Version $v becomes current. Agents use it from their next message.") },
            confirmButton = { TextButton(onClick = { confirmRollback = null; onRollback(v) }) { Text("Roll back") } },
            dismissButton = { TextButton(onClick = { confirmRollback = null }) { Text("Cancel") } },
        )
    }
}
