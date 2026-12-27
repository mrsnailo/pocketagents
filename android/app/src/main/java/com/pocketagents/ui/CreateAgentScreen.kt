package com.pocketagents.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.components.PaButtonGroupOption
import com.pocketagents.ui.components.PaFilterChip
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.SectionHeader
import org.json.JSONObject

/** Survives configuration changes and process death as a small JSON string. */
private val AgentCreateFormSaver = Saver<AgentCreateForm, String>(
    save = { form ->
        JSONObject().apply {
            put("name", form.name); put("description", form.description); put("instructions", form.instructions)
            put("avatarStyle", form.avatarStyle); put("avatarSeed", form.avatarSeed)
            put("modelGroup", form.modelGroup); put("approvalMode", form.approvalMode)
            form.pinnedModel?.let { put("model", it.toJson()) }
        }.toString()
    },
    restore = { raw ->
        runCatching {
            val o = JSONObject(raw)
            AgentCreateForm(
                name = o.optString("name"), description = o.optString("description"), instructions = o.optString("instructions"),
                avatarStyle = o.optString("avatarStyle", DEFAULT_AVATAR_STYLE), avatarSeed = o.optString("avatarSeed"),
                modelGroup = o.optString("modelGroup", "@fast"), pinnedModel = PinnedModel.fromConfig(o),
                approvalMode = o.optString("approvalMode", "ask_first"),
            )
        }.getOrNull()
    },
)

/**
 * "Create an agent" (Home › New chat). Owns its bridge connection through
 * [AgentViewModel]; [onCreated] fires once the runtime confirms the new agent.
 */
@Composable
fun CreateAgentScreen(
    onBack: () -> Unit,
    onCreated: (agentId: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val model = remember { AgentViewModel.create(context.applicationContext) }
    var state by remember { mutableStateOf(model.uiState) }
    DisposableEffect(model, lifecycleOwner) {
        model.observeState { state = it }
        model.connect(lifecycleOwner)
        onDispose { model.disconnect() }
    }
    val created = state.mutation.createdAgentId
    LaunchedEffect(created) { if (created != null) onCreated(created) }

    CreateAgentForm(
        submitting = state.mutation.inFlight || created != null,
        failureReason = state.mutation.failureReason,
        onBack = onBack,
        onSubmit = model::createAgent,
        onEdited = model::clearMutationFailure,
        modelProviders = state.modelProviders,
        modelsLoading = state.modelsLoading,
        modelsError = state.modelsError,
        onRequestModels = model::fetchModels,
        modifier = modifier,
    )
}

/** UI-only seam; persistence stays with the screen. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CreateAgentForm(
    submitting: Boolean,
    failureReason: String?,
    onBack: () -> Unit,
    onSubmit: (AgentCreateForm) -> Unit,
    onEdited: () -> Unit,
    modifier: Modifier = Modifier,
    modelProviders: List<ProviderModels> = emptyList(),
    modelsLoading: Boolean = false,
    modelsError: String? = null,
    onRequestModels: () -> Unit = {},
) {
    var form by rememberSaveable(stateSaver = AgentCreateFormSaver) {
        mutableStateOf(AgentCreateForm(avatarSeed = java.util.UUID.randomUUID().toString()))
    }
    var nameTouched by rememberSaveable { mutableStateOf(false) }
    var showingModelPicker by rememberSaveable { mutableStateOf(false) }
    fun edit(next: AgentCreateForm) { form = next; onEdited() }

    BackHandler(onBack = onBack)

    val runtimeFieldError = failureReason?.let(AgentFrames::fieldError)
    val nameError = runtimeFieldError?.takeIf { it == AgentFormError.NAME_TAKEN }
        ?: form.nameError?.takeIf { nameTouched || it != AgentFormError.NAME_REQUIRED }
    val generalError = when {
        failureReason == null || runtimeFieldError != null -> null
        failureReason == AgentViewModel.MUTATION_NOT_CONNECTED -> stringResource(R.string.agent_error_not_connected)
        failureReason == AgentViewModel.MUTATION_TIMEOUT -> stringResource(R.string.agent_error_timeout)
        else -> stringResource(R.string.agent_error_create_failed, failureReason)
    }

    Column(modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).imePadding()) {
        TopAppBar(
            title = { Text(stringResource(R.string.agent_create_title)) },
            navigationIcon = {
                IconButton(onClick = onBack) {
                    Icon(painterResource(R.drawable.ms_arrow_back), contentDescription = "Back")
                }
            },
        )
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                AgentAvatarBadge(AgentAvatar(seed = form.avatarSeed, style = form.avatarStyle), 72.dp)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.agent_create_avatar), style = MaterialTheme.typography.titleSmall)
                    OutlinedButton(
                        onClick = { edit(form.copy(avatarSeed = java.util.UUID.randomUUID().toString())) },
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Icon(painterResource(R.drawable.ms_casino), contentDescription = null)
                        Spacer(Modifier.width(8.dp))
                        Text(stringResource(R.string.agent_create_shuffle))
                    }
                }
            }
            AvatarStylePicker(
                seed = form.avatarSeed,
                selected = form.avatarStyle,
                onSelect = { edit(form.copy(avatarStyle = it)) },
            )
            OutlinedTextField(
                value = form.name,
                onValueChange = { nameTouched = true; edit(form.copy(name = it)) },
                label = { Text(stringResource(R.string.agent_create_name)) },
                singleLine = true,
                isError = nameError != null,
                supportingText = {
                    Row(Modifier.fillMaxWidth()) {
                        Text(nameError?.let { formErrorText(it) } ?: "", Modifier.weight(1f))
                        Text(stringResource(R.string.agent_create_counter, form.name.trim().codePointCount(0, form.name.trim().length), AGENT_NAME_MAX))
                    }
                },
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Next),
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = form.description,
                onValueChange = { edit(form.copy(description = it)) },
                label = { Text(stringResource(R.string.agent_create_description)) },
                isError = form.descriptionError != null,
                supportingText = {
                    Text(form.descriptionError?.let { formErrorText(it) } ?: stringResource(R.string.agent_create_description_hint))
                },
                maxLines = 3,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = form.instructions,
                onValueChange = { edit(form.copy(instructions = it)) },
                label = { Text(stringResource(R.string.agent_create_instructions)) },
                isError = form.instructionsError != null,
                supportingText = {
                    Text(form.instructionsError?.let { formErrorText(it) } ?: stringResource(R.string.agent_create_instructions_hint))
                },
                minLines = 4,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                modifier = Modifier.fillMaxWidth(),
            )
            SectionHeader("Behaviour")
            PaListGroup {
                val pinned = form.pinnedModel
                ProfilePreference(
                    title = stringResource(R.string.agent_create_model),
                    index = 0, count = 2,
                    note = when {
                        pinned != null -> "${pinned.label}. Falls back to ${if (form.modelGroup == "@fast") "Fast" else "Pro"} if it is unavailable."
                        form.modelGroup == "@fast" -> "Quick replies, tries free models first."
                        else -> "Deeper reasoning for complex work."
                    },
                ) {
                    ProfileChoices(
                        options = listOf(
                            PaButtonGroupOption("@fast", "Fast", iconRes = R.drawable.ms_bolt),
                            PaButtonGroupOption("@reasoning", "Pro", iconRes = R.drawable.ms_psychology),
                            PaButtonGroupOption("model", "Model", iconRes = R.drawable.ms_memory),
                        ),
                        selectedId = if (pinned != null) "model" else form.modelGroup,
                        onSelect = { choice ->
                            if (choice == "model") {
                                if (modelProviders.isEmpty() && !modelsLoading) onRequestModels()
                                showingModelPicker = true
                            } else {
                                edit(form.copy(modelGroup = choice, pinnedModel = null))
                            }
                        },
                        modifier = Modifier.selectableGroup(),
                    )
                }
                ProfilePreference(
                    title = stringResource(R.string.agent_create_asking),
                    index = 1, count = 2,
                    note = when (form.approvalMode) {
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
                        selectedId = form.approvalMode,
                        onSelect = { edit(form.copy(approvalMode = it)) },
                        modifier = Modifier.selectableGroup(),
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
        }
        Column(
            Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (generalError != null) {
                Text(generalError, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            }
            Button(
                onClick = { nameTouched = true; onSubmit(form) },
                enabled = form.isValid && !submitting && runtimeFieldError == null,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
            ) {
                if (submitting) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = LocalContentColor.current)
                    Spacer(Modifier.width(8.dp))
                }
                Text(stringResource(R.string.agent_create_action))
            }
        }
    }

    if (showingModelPicker) {
        ModelPickerSheet(
            providers = modelProviders,
            loading = modelsLoading,
            error = modelsError,
            selected = form.pinnedModel,
            onSelect = { choice ->
                edit(form.copy(pinnedModel = choice))
                showingModelPicker = false
            },
            onRetry = onRequestModels,
            onDismiss = { showingModelPicker = false },
        )
    }
}

@Composable
private fun formErrorText(error: AgentFormError): String = when (error) {
    AgentFormError.NAME_REQUIRED -> stringResource(R.string.agent_error_name_required)
    AgentFormError.NAME_TOO_LONG -> stringResource(R.string.agent_error_name_too_long, AGENT_NAME_MAX)
    AgentFormError.NAME_TAKEN -> stringResource(R.string.agent_error_name_taken)
    AgentFormError.DESCRIPTION_TOO_LONG -> stringResource(R.string.agent_error_description_too_long, AGENT_DESCRIPTION_MAX)
    AgentFormError.INSTRUCTIONS_TOO_LONG -> stringResource(R.string.agent_error_instructions_too_long, AGENT_INSTRUCTIONS_MAX)
}
