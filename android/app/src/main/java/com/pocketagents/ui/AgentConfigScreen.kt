package com.pocketagents.ui

import android.widget.Toast
import com.pocketagents.ui.theme.PaIconSize
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.selection.selectableGroup
import com.pocketagents.R
import com.pocketagents.ui.components.*
import com.pocketagents.ui.theme.groupItemShape
import com.pocketagents.ui.components.FloatingSaveBar
import org.json.JSONObject

/**
 * DiceBear 9.x styles offered in the avatar picker, characters first. Ids are stored in
 * agent config as `avatarStyle`; keep existing ids so saved agents keep their look.
 */
val AVATAR_STYLES: List<Pair<String, String>> = listOf(
    "adventurer" to "Adventurer",
    "avataaars" to "Cartoon",
    "big-smile" to "Smiley",
    "lorelei" to "Lorelei",
    "micah" to "Micah",
    "notionists" to "Sketch",
    "open-peeps" to "Peeps",
    "personas" to "Personas",
    "fun-emoji" to "Emoji",
    "bottts" to "Robot",
    "bottts-neutral" to "Bot",
    "pixel-art" to "Pixel",
    "shapes" to "Shapes",
    "identicon" to "Pattern",
)

val AVAILABLE_STYLES: Set<String> = AVATAR_STYLES.map { it.first }.toSet()

/**
 * Agent configuration editor (R8b). Replaces AgentProfileScreen.
 *
 * Built on [AgentDraft]: edits collect into a draft, a sticky save bar appears on
 * the first change, and SAVE sends one agents.update plus attach/detach diffs.
 * Back while dirty is blocked with a toast.
 */
@Composable
fun AgentConfigScreen(
    agentId: String,
    onBack: () -> Unit,
    onSaved: () -> Unit = {},
    onDeleted: () -> Unit = {},
    onOpenUsage: (String) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val model = remember { AgentViewModel.create(context.applicationContext) }
    var state by remember { mutableStateOf(model.uiState) }
    // The route's agent, never restored state: the host saves state per screen type, so a saved id
    // would reopen the previously viewed agent.
    val selectedId = agentId

    DisposableEffect(model, lifecycleOwner) {
        model.observeState { state = it }
        model.connect(lifecycleOwner)
        onDispose { model.disconnect() }
    }
    LaunchedEffect(selectedId, state.agents.map { it.id }) {
        if (state.agents.any { it.id == selectedId } && state.selectedAgentId != selectedId) {
            model.selectAgent(selectedId)
        }
    }

    val agent = state.agents.firstOrNull { it.id == selectedId }
    LaunchedEffect(state.mutation.deletedAgentId) {
        if (state.mutation.deletedAgentId == selectedId) onDeleted()
    }

    LaunchedEffect(state.saveConfirmed) {
        if (state.saveConfirmed > 0) android.widget.Toast.makeText(context, "Saved", android.widget.Toast.LENGTH_SHORT).show()
    }
    LaunchedEffect(state.saveError) {
        state.saveError?.let { android.widget.Toast.makeText(context, it, android.widget.Toast.LENGTH_LONG).show() }
    }

    AgentConfigEditor(
        agentId = selectedId,
        agent = agent,
        attachedSkillIds = state.attachedSkillIds,
        skillCatalog = state.skillCatalog,
        onBack = onBack,
        onSaved = onSaved,
        onOpenUsage = onOpenUsage,
        onUpdateAgent = { id, name, instructions, config, approval, description ->
            model.updateAgent(id, name, instructions, config, approval, description = description)
        },
        onToggleSkill = { id, skill, attach -> model.toggleSkill(id, skill, attach) },
        modifier = modifier,
        mcpServers = state.mcpServers,
        attachedMcpServerIds = state.attachedMcpServerIds,
        onSetMcpAttached = { id, server, attach -> model.setMcpAttached(id, server, attach) },
        modelProviders = state.modelProviders,
        modelsLoading = state.modelsLoading,
        modelsError = state.modelsError,
        onRequestModels = model::fetchModels,
        canDelete = state.agents.size > 1,
        deleting = state.mutation.inFlight,
        deleteFailure = state.mutation.failureReason,
        onDelete = { model.deleteAgent(selectedId) },
    )
}

/** UI-only editor seam; callbacks retain persistence and bridge ownership in the screen. */
@Composable
internal fun AgentConfigEditor(
    agentId: String,
    agent: AgentItem?,
    attachedSkillIds: Set<String>,
    onBack: () -> Unit,
    onSaved: () -> Unit,
    onOpenUsage: (String) -> Unit = {},
    onUpdateAgent: (id: String, name: String?, instructions: String?, configJson: String?, approval: String?, description: String?) -> Unit,
    onToggleSkill: (String, String, Boolean) -> Unit,
    modifier: Modifier = Modifier,
    mcpServers: List<McpServerInfo> = emptyList(),
    attachedMcpServerIds: Set<String> = emptySet(),
    onSetMcpAttached: (String, String, Boolean) -> Unit = { _, _, _ -> },
    modelProviders: List<ProviderModels> = emptyList(),
    modelsLoading: Boolean = false,
    modelsError: String? = null,
    onRequestModels: () -> Unit = {},
    canDelete: Boolean = false,
    deleting: Boolean = false,
    deleteFailure: String? = null,
    onDelete: () -> Unit = {},
    skillCatalog: List<AgentSkillOption> = emptyList(),
) {
    val context = LocalContext.current
    val selectedId = agentId
    // Maintain an AgentDraft
    var draft by remember(selectedId, agent?.id, agent?.name, agent?.description, agent?.instructions, agent?.configJson, attachedSkillIds, attachedMcpServerIds) {
        val snap = AgentSnapshot(
            id = selectedId,
            name = agent?.name.orEmpty(),
            description = agent?.description.orEmpty(),
            instructions = agent?.instructions.orEmpty(),
            configJson = agent?.configJson.orEmpty(),
            attachedSkillIds = attachedSkillIds,
            attachedMcpServerIds = attachedMcpServerIds,
        )
        val edit = AgentEditing(
            name = snap.name,
            description = snap.description,
            instructions = snap.instructions,
            configJson = snap.configJson,
            attachedSkillIds = snap.attachedSkillIds,
            attachedMcpServerIds = snap.attachedMcpServerIds,
        )
        mutableStateOf(AgentDraft(snapshot = snap, editing = edit))
    }

    // Config JSON parsed fields
    val parsedConfig = remember(draft.editing.configJson) {
        runCatching { JSONObject(draft.editing.configJson) }.getOrElse { JSONObject() }
    }

    val fallbackAvatar = avatarFor(selectedId)
    val defaultStyle = fallbackAvatar.style
    val defaultSeed = fallbackAvatar.seed
    var editingIdentity by rememberSaveable(selectedId) { mutableStateOf(false) }
    var page by rememberSaveable(selectedId) { mutableStateOf("main") }
    var showingModelPicker by rememberSaveable(selectedId) { mutableStateOf(false) }

    val currentStyle = parsedConfig.optString("avatarStyle").takeIf { it in AVAILABLE_STYLES } ?: defaultStyle
    val currentSeed = parsedConfig.optString("avatarSeed").takeIf { it.isNotBlank() } ?: defaultSeed
    val currentModelGroup = if (parsedConfig.optString("modelGroup") in setOf("@reasoning", "@pro")) "@reasoning" else "@fast"
    val pinnedModel = PinnedModel.fromConfig(parsedConfig)
    val builtInRows = BuiltInTools.rows(mcpServers, draft.editing.attachedMcpServerIds)
    var currentApproval by remember(selectedId, agent?.approvalMode) {
        mutableStateOf(agent?.approvalMode ?: "ask_first")
    }

    fun updateConfigField(key: String, value: Any) {
        val updated = JSONObject(parsedConfig.toString())
        updated.put(key, value)
        draft = draft.copy(
            editing = draft.editing.copy(configJson = updated.toString())
        )
    }

    /** Fast/Pro select a group and clear any pinned model; Model pins one (design §4.2). */
    fun selectModelGroup(group: String) {
        val updated = JSONObject(parsedConfig.toString())
        updated.put("modelGroup", group)
        if (updated.has("model")) updated.put("model", JSONObject.NULL)
        draft = draft.copy(editing = draft.editing.copy(configJson = updated.toString()))
    }

    fun pinModel(model: PinnedModel) {
        val updated = JSONObject(parsedConfig.toString())
        if (!updated.has("modelGroup")) updated.put("modelGroup", currentModelGroup)
        updated.put("model", model.toJson())
        draft = draft.copy(editing = draft.editing.copy(configJson = updated.toString()))
    }

    val isDirty = draft.dirty || (currentApproval != (agent?.approvalMode ?: "ask_first"))

    // Intercept back button when dirty
    val handleBackAttempt = {
        if (page != "main") {
            page = "main"
        } else if (isDirty) {
            Toast.makeText(context, "UNSAVED · SAVE OR DISCARD FIRST", Toast.LENGTH_SHORT).show()
        } else {
            onBack()
        }
    }
    BackHandler(enabled = true, onBack = handleBackAttempt)

    fun saveDraft() {
        val plan = draft.savePlan()
        val update = plan.update
        val nameToSave = update?.name ?: draft.editing.name.takeIf { it != draft.snapshot.name }
        val descriptionToSave = update?.description ?: draft.editing.description.takeIf { it != draft.snapshot.description }
        val instructionsToSave = update?.instructions ?: draft.editing.instructions.takeIf { it != draft.snapshot.instructions }
        val configToSave = update?.configJson ?: draft.editing.configJson.takeIf { it != draft.snapshot.configJson }
        val approvalToSave = currentApproval.takeIf { it != agent?.approvalMode }

        onUpdateAgent(selectedId, nameToSave, instructionsToSave, configToSave, approvalToSave, descriptionToSave)

        plan.attachSkills.forEach { skillId ->
            onToggleSkill(selectedId, skillId, true)
        }
        plan.detachSkills.forEach { skillId ->
            onToggleSkill(selectedId, skillId, false)
        }
        plan.attachMcpServers.forEach { serverId -> onSetMcpAttached(selectedId, serverId, true) }
        plan.detachMcpServers.forEach { serverId -> onSetMcpAttached(selectedId, serverId, false) }

        // Reset snapshot to current state
        draft = AgentDraft(
            snapshot = AgentSnapshot(
                id = selectedId,
                name = draft.editing.name,
                description = draft.editing.description,
                instructions = draft.editing.instructions,
                configJson = draft.editing.configJson,
                attachedSkillIds = draft.editing.attachedSkillIds,
                attachedMcpServerIds = draft.editing.attachedMcpServerIds,
            ),
            editing = draft.editing.copy(),
        )
        onSaved()
    }

    fun discardDraft() {
        draft = AgentDraft(
            snapshot = draft.snapshot,
            editing = AgentEditing(
                name = draft.snapshot.name,
                description = draft.snapshot.description,
                instructions = draft.snapshot.instructions,
                configJson = draft.snapshot.configJson,
                attachedSkillIds = draft.snapshot.attachedSkillIds,
                attachedMcpServerIds = draft.snapshot.attachedMcpServerIds,
            )
        )
        currentApproval = agent?.approvalMode ?: "ask_first"
    }

    Column(modifier = modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).imePadding()) {
        TopAppBar(
            title = {
                Text(
                    when (page) {
                        "tools" -> "Built-in tools"
                        "mcp" -> "MCP servers"
                        "skills" -> "Skills"
                        "instructions" -> "Instructions"
                        else -> "Agent settings"
                    }
                )
            },
            navigationIcon = {
                IconButton(onClick = handleBackAttempt) {
                    Icon(painterResource(R.drawable.ms_arrow_back), contentDescription = "Back")
                }
            },
        )
        Box(Modifier.weight(1f)) {
            if (page == "skills") {
                AgentSkillsPage(
                    agentName = draft.editing.name.ifBlank { "this agent" },
                    skills = skillCatalog,
                    attachedSkillIds = draft.editing.attachedSkillIds,
                    onToggle = { skillId, attach ->
                        val ids = draft.editing.attachedSkillIds
                        draft = draft.copy(editing = draft.editing.copy(attachedSkillIds = if (attach) ids + skillId else ids - skillId))
                    },
                )
            } else if (page == "instructions") {
                Column(Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "These instructions apply to every session with this agent.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    OutlinedTextField(
                        value = draft.editing.instructions,
                        onValueChange = { draft = draft.copy(editing = draft.editing.copy(instructions = it)) },
                        label = { Text("Instructions / persona") },
                        modifier = Modifier.fillMaxWidth().weight(1f),
                    )
                }
            } else if (page == "tools") {
                BuiltInToolsPage(
                    agentName = draft.editing.name.ifBlank { "this agent" },
                    rows = builtInRows,
                    onToggle = { serverId, attach ->
                        val ids = draft.editing.attachedMcpServerIds
                        draft = draft.copy(editing = draft.editing.copy(attachedMcpServerIds = if (attach) ids + serverId else ids - serverId))
                    },
                )
            } else if (page == "mcp") {
                val bundledNames = BuiltInTools.SPECS.map { it.serverName }.toSet()
                val customServers = mcpServers.filter { it.name !in bundledNames }
                AgentMcpServersPage(
                    agentName = draft.editing.name.ifBlank { "this agent" },
                    servers = customServers,
                    attachedServerIds = draft.editing.attachedMcpServerIds,
                    onToggle = { serverId, attach ->
                        val ids = draft.editing.attachedMcpServerIds
                        draft = draft.copy(editing = draft.editing.copy(attachedMcpServerIds = if (attach) ids + serverId else ids - serverId))
                    },
                )
            } else Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 8.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    AgentAvatarBadge(fallbackAvatar.copy(seed = currentSeed, style = currentStyle), 72.dp)
                    Column(Modifier.weight(1f)) {
                        Text(
                            text = draft.editing.name.ifBlank { "Agent" },
                            style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                            maxLines = 1,
                            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                        )
                        Text(
                            text = draft.editing.description.ifBlank { "Personal agent" },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 2,
                            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                        )
                    }
                    FilledTonalButton(onClick = { editingIdentity = !editingIdentity }, modifier = Modifier.heightIn(min = 40.dp)) {
                        Text(if (editingIdentity) "Done" else "Edit")
                    }
                }
                if (editingIdentity) {
                    Surface(shape = RoundedCornerShape(12.dp), color = MaterialTheme.colorScheme.surfaceContainerLow) {
                        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            OutlinedTextField(
                                value = draft.editing.name,
                                onValueChange = { draft = draft.copy(editing = draft.editing.copy(name = it)) },
                                label = { Text("Name") }, modifier = Modifier.fillMaxWidth(), singleLine = true,
                            )
                            OutlinedTextField(
                                value = draft.editing.description,
                                onValueChange = { if (it.length <= 300) draft = draft.copy(editing = draft.editing.copy(description = it)) },
                                label = { Text("Description") },
                                supportingText = { Text("Shown under the name. ${draft.editing.description.length}/300") },
                                modifier = Modifier.fillMaxWidth(), maxLines = 3,
                            )
                            Text("Avatar", style = MaterialTheme.typography.titleSmall)
                            AvatarStylePicker(
                                seed = currentSeed,
                                selected = currentStyle,
                                onSelect = { updateConfigField("avatarStyle", it) },
                            )
                            OutlinedTextField(value = currentSeed, onValueChange = { updateConfigField("avatarSeed", it) },
                                label = { Text("Avatar seed") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
                            OutlinedButton(onClick = { updateConfigField("avatarSeed", java.util.UUID.randomUUID().toString()) }) {
                                Icon(painterResource(R.drawable.ms_casino), contentDescription = null)
                                Spacer(Modifier.width(8.dp))
                                Text("Shuffle")
                            }
                        }
                    }
                }
                SectionHeader("Behaviour", Modifier.padding(top = 16.dp))
                PaListGroup {
                    PaListItem(
                        headline = "Instructions",
                        supporting = draft.editing.instructions.ifBlank { "Add instructions for every session" },
                        index = 0, count = 3,
                        leading = { ProfileIcon(R.drawable.ms_edit_square) },
                        trailing = { ProfileIcon(R.drawable.ms_chevron_right) },
                        onClick = { page = "instructions" },
                    )
                    ProfilePreference(
                        title = "Models",
                        index = 1,
                        note = when {
                            pinnedModel != null -> "${pinnedModel.label}. Falls back to ${if (currentModelGroup == "@fast") "Fast" else "Pro"} if it is unavailable."
                            currentModelGroup == "@fast" -> "Quick replies, tries free models first."
                            else -> "Deeper reasoning for complex work."
                        },
                    ) {
                        ProfileChoices(
                            options = listOf(
                                PaButtonGroupOption("@fast", "Fast", iconRes = R.drawable.ms_bolt),
                                PaButtonGroupOption("@reasoning", "Pro", iconRes = R.drawable.ms_psychology),
                                PaButtonGroupOption("model", "Model", iconRes = R.drawable.ms_memory),
                            ),
                            selectedId = if (pinnedModel != null) "model" else currentModelGroup,
                            onSelect = { choice ->
                                if (choice == "model") {
                                    if (modelProviders.isEmpty() && !modelsLoading) onRequestModels()
                                    showingModelPicker = true
                                } else if (choice != currentModelGroup || pinnedModel != null) {
                                    selectModelGroup(choice)
                                }
                            },
                            modifier = Modifier.selectableGroup(),
                        )
                        if (pinnedModel != null) {
                            TextButton(onClick = {
                                if (modelProviders.isEmpty() && !modelsLoading) onRequestModels()
                                showingModelPicker = true
                            }) { Text("Change model") }
                        }
                    }
                    ProfilePreference(
                        title = "Asking",
                        index = 2,
                        note = when (currentApproval) {
                            "plan_only" -> "Proposes a plan and stops. Nothing runs until you approve."
                            "accept_edits" -> "Edits files in its workspace without asking. Sends and deletes still ask."
                            else -> "Asks before every tool call. A run can wait until you answer."
                        },
                    ) {
                        ProfileChoices(
                            options = listOf(
                                PaButtonGroupOption("plan_only", "Plan"),
                                PaButtonGroupOption("accept_edits", "Accept"),
                                PaButtonGroupOption("ask_first", "Ask"),
                            ),
                            selectedId = currentApproval,
                            onSelect = { currentApproval = it },
                            modifier = Modifier.selectableGroup(),
                        )
                    }
                }
                SectionHeader("Capabilities", Modifier.padding(top = 16.dp))
                PaListGroup {
                    val skillNames = skillCatalog.associate { it.id to it.name }
                    val attached = draft.editing.attachedSkillIds.map { skillNames[it] ?: "Removed skill" }.sortedBy { it.lowercase() }
                    PaListItem(
                        headline = "Skills", supporting = if (attached.isEmpty()) "None yet" else attached.joinToString(", "),
                        index = 0, count = 3, leading = { ProfileIcon(R.drawable.ms_extension) }, trailing = { ProfileIcon(R.drawable.ms_chevron_right) },
                        onClick = { page = "skills" },
                    )
                    PaListItem(
                        headline = "MCP servers",
                        supporting = BuiltInTools.mcpServersSummary(mcpServers, draft.editing.attachedMcpServerIds),
                        index = 1,
                        count = 3,
                        leading = { ProfileIcon(R.drawable.ms_hub) },
                        trailing = { ProfileIcon(R.drawable.ms_chevron_right) },
                        onClick = { page = "mcp" },
                    )
                    PaListItem(headline = "Built-in tools", supporting = BuiltInTools.summary(builtInRows),
                        index = 2, count = 3, leading = { Icon(painterResource(R.drawable.ms_build), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                        trailing = { ProfileIcon(R.drawable.ms_chevron_right) },
                        onClick = { page = "tools" })
                }
                SectionHeader("Usage", Modifier.padding(top = 16.dp))
                PaListGroup {
                    PaListItem(
                        headline = "Usage & limits",
                        supporting = "Tokens, cost, budgets and activity for this agent",
                        index = 0,
                        count = 1,
                        leading = { ProfileIcon(R.drawable.ms_monitoring) },
                        trailing = { ProfileIcon(R.drawable.ms_chevron_right) },
                        onClick = { onOpenUsage(agentId) },
                    )
                }
                if (agent != null) {
                    DeleteAgentSection(
                        agentName = agent.name.ifBlank { "this agent" },
                        canDelete = canDelete,
                        deleting = deleting,
                        failure = deleteFailure,
                        onDelete = onDelete,
                        modifier = Modifier.padding(top = 24.dp),
                    )
                }
                Spacer(Modifier.height(24.dp))
            }
        }

        if (showingModelPicker) {
            ModelPickerSheet(
                providers = modelProviders,
                loading = modelsLoading,
                error = modelsError,
                selected = pinnedModel,
                onSelect = { choice ->
                    pinModel(choice)
                    showingModelPicker = false
                },
                onRetry = onRequestModels,
                onDismiss = { showingModelPicker = false },
            )
        }

        // Sticky save bar when dirty.
        if (isDirty) {
            FloatingSaveBar(
                visible = true,
                onDiscard = ::discardDraft,
                onSave = ::saveDraft,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
            )
        }
    }
}

@Composable
internal fun ProfileIcon(resource: Int) {
    Icon(painterResource(resource), contentDescription = null,
        modifier = Modifier.size(PaIconSize.Standard), tint = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
internal fun ProfilePreference(title: String, index: Int, note: String, count: Int = 3, content: @Composable () -> Unit) {
    Surface(shape = groupItemShape(index, count), color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(title, style = MaterialTheme.typography.titleSmall)
            content()
            Text(note, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** Keep every option readable when equal-width segments cannot fit large labels. */
@Composable
internal fun ProfileChoices(
    options: List<PaButtonGroupOption>,
    selectedId: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    BoxWithConstraints(modifier) {
        val largeText = LocalDensity.current.fontScale > 1.3f
        if (largeText || maxWidth < 240.dp) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                options.forEach { option ->
                    key(option.id) {
                        PaFilterChip(option.label, option.id == selectedId, { onSelect(option.id) }, Modifier.fillMaxWidth())
                    }
                }
            }
        } else {
            PaButtonGroup(options, selectedId, onSelect)
        }
    }
}

/** Destructive footer: one tap opens a confirmation, which sends `agents.delete`. */
@Composable
private fun DeleteAgentSection(
    agentName: String,
    canDelete: Boolean,
    deleting: Boolean,
    failure: String?,
    onDelete: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var confirming by rememberSaveable { mutableStateOf(false) }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(
            onClick = { confirming = true },
            enabled = canDelete && !deleting,
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
            border = androidx.compose.foundation.BorderStroke(1.dp,
                if (canDelete && !deleting) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.outlineVariant),
        ) {
            if (deleting) {
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.error)
            } else {
                Icon(painterResource(R.drawable.ms_delete), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
            }
            Spacer(Modifier.width(8.dp))
            Text(stringResource(R.string.agent_delete_action))
        }
        val message = when {
            failure == "LAST_AGENT" || !canDelete -> stringResource(R.string.agent_delete_last)
            failure == AgentViewModel.MUTATION_NOT_CONNECTED -> stringResource(R.string.agent_error_not_connected)
            failure == AgentViewModel.MUTATION_TIMEOUT -> stringResource(R.string.agent_error_timeout)
            failure != null -> stringResource(R.string.agent_delete_failed, failure)
            else -> null
        }
        if (message != null) {
            Text(
                message,
                style = MaterialTheme.typography.bodySmall,
                color = if (failure != null && failure != "LAST_AGENT") MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
    if (confirming) {
        AlertDialog(
            onDismissRequest = { confirming = false },
            shape = MaterialTheme.shapes.extraLarge,
            icon = { Icon(painterResource(R.drawable.ms_delete), contentDescription = null, tint = MaterialTheme.colorScheme.error) },
            title = { Text(stringResource(R.string.agent_delete_title, agentName)) },
            text = { Text(stringResource(R.string.agent_delete_confirmation)) },
            confirmButton = {
                Button(
                    onClick = { confirming = false; onDelete() },
                    modifier = Modifier.heightIn(min = 48.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) { Text(stringResource(R.string.agent_delete_confirm)) }
            },
            dismissButton = {
                TextButton(onClick = { confirming = false }, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(stringResource(R.string.pa_cancel))
                }
            },
        )
    }
}

/** Picker to attach/detach installed skills for an agent; changes are saved with the agent. */
@Composable
fun AgentSkillsPage(
    agentName: String,
    skills: List<AgentSkillOption>,
    attachedSkillIds: Set<String>,
    onToggle: (skillId: String, attach: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        if (skills.isEmpty()) {
            Text(
                "No skills installed yet. Add skills in Settings › Connections & abilities › Skills, then attach them here.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(vertical = 12.dp),
            )
        } else {
            PaListGroup {
                skills.forEachIndexed { index, skill ->
                    val isAttached = skill.id in attachedSkillIds
                    PaListItem(
                        headline = skill.name,
                        supporting = if (!skill.enabled) "Off in Settings" else skill.description.ifBlank { "No description" },
                        index = index,
                        count = skills.size,
                        onClick = { onToggle(skill.id, !isAttached) },
                        leading = { ProfileIcon(R.drawable.ms_extension) },
                        trailing = {
                            Switch(
                                checked = isAttached,
                                onCheckedChange = { checked -> onToggle(skill.id, checked) },
                                modifier = Modifier.semantics { contentDescription = "Attach ${skill.name} to $agentName" },
                            )
                        },
                    )
                }
            }
            Text(
                "Attached skills are offered to $agentName in every session. Save to apply.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 4.dp, vertical = 12.dp),
            )
        }
    }
}

/** Picker to attach/detach custom MCP servers for an agent. */
@Composable
fun AgentMcpServersPage(
    agentName: String,
    servers: List<McpServerInfo>,
    attachedServerIds: Set<String>,
    onToggle: (serverId: String, attach: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        if (servers.isEmpty()) {
            Text(
                "No custom MCP servers configured yet. Add servers under Settings → Capabilities to attach them to agents.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(vertical = 12.dp),
            )
        } else {
            PaListGroup {
                servers.forEachIndexed { index, server ->
                    val isAttached = server.id in attachedServerIds
                    val toolCount = if (server.agentTools.isNotEmpty()) server.agentTools.size else server.allowedTools.size
                    val supporting = when {
                        !server.enabled -> "OFF IN SETTINGS"
                        toolCount > 0 -> "$toolCount tools available"
                        else -> "No tools"
                    }
                    PaListItem(
                        headline = server.name,
                        supporting = supporting,
                        index = index,
                        count = servers.size,
                        enabled = server.enabled || isAttached,
                        onClick = { onToggle(server.id, !isAttached) },
                        leading = { ProfileIcon(R.drawable.ms_hub) },
                        trailing = {
                            Switch(
                                checked = isAttached,
                                enabled = server.enabled || isAttached,
                                onCheckedChange = { checked -> onToggle(server.id, checked) },
                                modifier = Modifier.semantics { contentDescription = "Attach ${server.name} to $agentName" },
                            )
                        },
                    )
                }
            }
            Text(
                "Attached agents get read tools from these servers. Side-effecting tools will ask for approval before running.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 4.dp, vertical = 12.dp),
            )
        }
    }
}
