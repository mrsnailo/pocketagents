package com.pocketagents.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pocketagents.BuildConfig
import com.pocketagents.R
import com.pocketagents.ui.backup.BackupPages
import com.pocketagents.ui.components.*
import com.pocketagents.ui.theme.*
import org.json.JSONObject

/**
 * Renovated Settings Screen in Material 3 Expressive per ui renovation spec §R7
 * and Prototype Screen Settings.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsScreen(
    uiState: SettingsUiState,
    onBack: () -> Unit,
    onTestAndSaveProvider: (String, String, String?) -> Unit,
    onRemoveProviderKey: (String) -> Unit = {},
    onToggleTool: (String, Boolean) -> Unit,
    onUpdateToolConfig: (String, JSONObject, Long) -> Unit,
    onDismissError: () -> Unit,
    onWake: () -> Unit,
    onReconnect: () -> Unit,
    showBackButton: Boolean = false,
    rootReset: Int = 0,
    initialPage: String? = null,
    onSaveModelGroupOrder: (String, List<String>) -> Unit = { _, _ -> },
    onResetModelGroupOrder: (String) -> Unit = {},
    onRefresh: () -> Unit = {},
    themePrefs: ThemePrefs = ThemePrefs(),
    onUpdateThemePrefs: (ThemePrefs) -> Unit = {},
    onOpenAgent: (String) -> Unit = {},
    onClearBrowserSpace: (String) -> Unit = {},
    onClearAllBrowserData: () -> Unit = {},
    onSaveBrowserHttpHosts: (List<String>) -> Unit = {},
    onRetryBrowserCapabilities: () -> Unit = {},
    onOpenUsage: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    var currentSubpage by rememberSaveable { mutableStateOf(initialPage) }
    var remoteTtlMs by rememberSaveable { mutableStateOf(com.pocketagents.admin.RemoteAccessManager.DEFAULT_TTL_MS) }
    val assistState = com.pocketagents.ui.assist.rememberWritingAssistSettings()
    var selectedProviderId by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedGroupId by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedToolId by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedSkillId by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedServerId by rememberSaveable { mutableStateOf<String?>(null) }
    // Server pages opened from Connections go back there, not to the MCP tab.
    var mcpReturnPage by rememberSaveable { mutableStateOf<String?>(null) }
    var addAggregatorId by rememberSaveable { mutableStateOf<String?>(null) }

    // Skills/MCP own a bridge session, opened only once those tabs or pages are used.
    val capContext = LocalContext.current
    val capLazy = remember { lazy { com.pocketagents.ui.settings.capabilities.CapabilitiesViewModel.create(capContext) } }
    val needsCap = currentSubpage in CAPABILITY_PAGES
    val capVm = if (needsCap || capLazy.isInitialized()) capLazy.value else null
    LaunchedEffect(capVm) { capVm?.connect() }
    capVm?.let { com.pocketagents.ui.settings.capabilities.McpOAuthEffects(it) }
    DisposableEffect(Unit) { onDispose { if (capLazy.isInitialized()) capLazy.value.disconnect() } }

    // Backup & restore owns a bridge session too, opened only while its pages are used.
    val backupLazy = remember { lazy { com.pocketagents.ui.backup.BackupViewModel.create(capContext) } }
    val backupVm = if (currentSubpage in com.pocketagents.ui.backup.BACKUP_PAGES || backupLazy.isInitialized()) backupLazy.value else null
    LaunchedEffect(backupVm) { backupVm?.connect() }
    DisposableEffect(Unit) { onDispose { if (backupLazy.isInitialized()) backupLazy.value.disconnect() } }

    val savedPages = rememberSaveableStateHolder()
    val deepPage = com.pocketagents.ui.nav.SettingsDeepLink.page
    LaunchedEffect(deepPage) {
        if (deepPage != null) {
            currentSubpage = deepPage
            com.pocketagents.ui.nav.SettingsDeepLink.page = null
        }
    }
    var consumedReset by rememberSaveable { mutableIntStateOf(rootReset) }
    LaunchedEffect(rootReset) {
        if (rootReset != consumedReset) {
            consumedReset = rootReset
            currentSubpage = null
            mcpReturnPage = null
        }
    }

    val back: () -> Unit = {
        when {
            currentSubpage != null -> {
                when (currentSubpage) {
                    "provider" -> {
                        selectedProviderId = null
                        currentSubpage = "models"
                    }
                    "group" -> {
                        selectedGroupId = null
                        currentSubpage = "models"
                    }
                    "tool" -> {
                        selectedToolId = null
                        currentSubpage = "tools"
                    }
                    "skill" -> {
                        capVm?.closeSkill()
                        selectedSkillId = null
                        currentSubpage = "skills"
                    }
                    "skill-add" -> currentSubpage = "skills"
                    "mcp-server" -> {
                        selectedServerId = null
                        currentSubpage = mcpReturnPage ?: "mcp"
                    }
                    "mcp-add" -> currentSubpage = mcpReturnPage ?: "mcp"
                    "accounts" -> { currentSubpage = mcpReturnPage ?: "abilities"; mcpReturnPage = null }
                    "connections" -> { mcpReturnPage = null; currentSubpage = "abilities" }
                    "conn-calendar", "conn-mail" -> { capVm?.dismissMailMessages(); currentSubpage = "abilities" }
                    "providers", "groups" -> currentSubpage = "models"
                    "tools", "skills", "mcp", "browser", "assist", "agent-changes" -> { mcpReturnPage = null; currentSubpage = "abilities" }
                    "assist-model", "assist-access", "assist-apps" -> currentSubpage = "assist"
                    in com.pocketagents.ui.backup.BACKUP_PAGES -> currentSubpage = com.pocketagents.ui.backup.backupParent(currentSubpage!!)
                    else -> currentSubpage = null
                }
            }
            showBackButton -> onBack()
        }
    }

    BackHandler(enabled = currentSubpage != null || showBackButton, onBack = back)

    Surface(
        modifier = modifier.fillMaxSize(),
        color = MaterialTheme.colorScheme.surface,
    ) {
        Column(Modifier.fillMaxSize()) {
            // Provider and tool messages show on their own page, next to the button that caused them.
            val feedback = listOfNotNull(uiState.error.takeUnless { selectedProviderId != null }, uiState.groupsError,
                uiState.tools.firstOrNull { it.id == selectedToolId }?.message)
            if (feedback.isNotEmpty()) {
                Column(Modifier.fillMaxWidth().heightIn(max = 160.dp).verticalScroll(rememberScrollState())
                    .semantics { liveRegion = LiveRegionMode.Polite }) {
                    feedback.distinct().forEach { message ->
                        Text(message, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp))
                    }
                }
            }
            if (currentSubpage == null) {
                // Settings Root Header
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp, vertical = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (showBackButton) {
                        IconButton(onClick = onBack) {
                            Icon(
                                painter = painterResource(id = R.drawable.ms_arrow_back),
                                contentDescription = "Back",
                                tint = MaterialTheme.colorScheme.onSurface,
                            )
                        }
                    }
                    Text(
                        text = stringResource(id = R.string.settings_title),
                        style = MaterialTheme.typography.headlineLarge.copy(fontWeight = FontWeight.Bold),
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }

                // R5: no tabs. Skills, MCP servers and Agents are pages under the rows below.
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    savedPages.SaveableStateProvider("root-$consumedReset") {
                        SettingsGeneralContent(
                            uiState = uiState,
                            themePrefs = themePrefs,
                            onUpdateThemePrefs = onUpdateThemePrefs,
                            onOpenSubpage = { page -> currentSubpage = page },
                            onOpenUsage = onOpenUsage,
                        )
                    }
                }
            } else {
                // Subpage View
                savedPages.SaveableStateProvider("$currentSubpage-$selectedProviderId-$selectedGroupId-$selectedToolId-$selectedSkillId-$selectedServerId") {
                val cap = capVm?.state?.collectAsStateWithLifecycle()?.value
                SettingsSubpageContainer(
                    page = currentSubpage ?: "",
                    title = when (currentSubpage) {
                        "models" -> "Models"
                        "abilities" -> "Connections & abilities"
                        "skills" -> "Skills"
                        "agent-changes" -> "Changes made by agents"
                        "mcp" -> "MCP servers"
                        "agents" -> "Agents"
                        "providers" -> "Providers"
                        "provider" -> SUPPORTED_PROVIDER_LABELS[selectedProviderId] ?: "Provider"
                        "groups" -> "Model groups"
                        "group" -> uiState.modelGroups.firstOrNull { it.id == selectedGroupId }?.label?.let { "$it models" } ?: "Model group"
                        "tools" -> "Built-in tools"
                        "tool" -> toolLabel(selectedToolId.orEmpty())
                        "diagnostics" -> "Diagnostics"
                        "remote" -> "Remote access"
                        "assist" -> "Writing assist"
                        "assist-model" -> "Writing model"
                        "assist-access" -> "Floating button"
                        "assist-apps" -> "Hidden in"
                        "browser" -> "Browser"
                        "accounts" -> "Accounts"
                        "connections" -> "Connections"
                        "conn-calendar" -> "Calendar"
                        "conn-mail" -> "Mail"
                        "skill-add" -> "Add skill"
                        "skill" -> cap?.skill(selectedSkillId)?.name ?: cap?.skillDetail?.name ?: "Skill"
                        "mcp-add" -> com.pocketagents.ui.settings.capabilities.CONNECTION_AGGREGATORS.firstOrNull { it.id == addAggregatorId }?.let { "Add ${it.name}" } ?: "Add MCP server"
                        "mcp-server" -> cap?.server(selectedServerId)?.name ?: "MCP server"
                        in com.pocketagents.ui.backup.BACKUP_PAGES -> com.pocketagents.ui.backup.backupTitle(currentSubpage!!)
                        else -> "Settings"
                    },
                    onBack = back,
                    // These pages scroll on their own (lists with search and FABs).
                    scroll = currentSubpage !in setOf("skills", "mcp", "agents"),
                ) {
                    when (currentSubpage) {
                        "models" -> SettingsModelsPage(
                            uiState = uiState,
                            onSelectProvider = { id -> selectedProviderId = id; currentSubpage = "provider" },
                            onSelectGroup = { id -> selectedGroupId = id; currentSubpage = "group" },
                        )
                        "abilities" -> { val vm = capVm; if (vm != null && cap != null) {
                            SettingsAbilitiesRows(
                                uiState = uiState,
                                cap = cap,
                                onOpenSubpage = { page -> mcpReturnPage = null; currentSubpage = page },
                            )
                            com.pocketagents.ui.settings.capabilities.ConnectionsPage(
                                state = cap,
                                onConnect = vm::connectApp,
                                onOpenServer = { id -> selectedServerId = id; vm.openServer(id); mcpReturnPage = "abilities"; currentSubpage = "mcp-server" },
                                onOpenAccounts = { mcpReturnPage = "abilities"; currentSubpage = "accounts" },
                                onAddCustom = { a -> vm.startServerAdd(); addAggregatorId = a?.id; mcpReturnPage = "abilities"; currentSubpage = "mcp-add" },
                                onDismissMessage = vm::dismissMcpMessages,
                                onRetry = vm::connect,
                                phoneRows = {
                                    com.pocketagents.ui.settings.capabilities.ConnectionsPhoneRows(
                                        mail = cap.mail,
                                        onOpenCalendar = { currentSubpage = "conn-calendar" },
                                        onOpenMail = { vm.dismissMailMessages(); currentSubpage = "conn-mail" },
                                    )
                                },
                            )
                            SettingsAllServersRows(
                                cap = cap,
                                onOpenMcp = { mcpReturnPage = null; currentSubpage = "mcp" },
                                onOpenAccounts = { mcpReturnPage = "abilities"; currentSubpage = "accounts" },
                            )
                        } }
                        "skills" -> capVm?.let { vm ->
                            com.pocketagents.ui.settings.capabilities.SkillsTabContent(
                                state = cap ?: return@let,
                                onAdd = { vm.startSkillAdd(); currentSubpage = "skill-add" },
                                onOpen = { id -> selectedSkillId = id; vm.openSkill(id); currentSubpage = "skill" },
                                onToggle = vm::setSkillEnabled,
                                onRetry = vm::connect,
                                onDismissMessage = vm::dismissSkillsMessages,
                                modifier = Modifier.weight(1f),
                            )
                        }
                        "mcp" -> capVm?.let { vm ->
                            com.pocketagents.ui.settings.capabilities.McpTabContent(
                                state = cap ?: return@let,
                                onAdd = { vm.startServerAdd(); mcpReturnPage = null; addAggregatorId = null; currentSubpage = "mcp-add" },
                                onOpen = { id -> selectedServerId = id; vm.openServer(id); mcpReturnPage = null; currentSubpage = "mcp-server" },
                                onToggle = vm::setServerEnabled,
                                onRefresh = vm::refreshServers,
                                onRetry = vm::connect,
                                onDismissMessage = vm::dismissMcpMessages,
                                modifier = Modifier.weight(1f),
                            )
                        }
                        "agent-changes" -> capVm?.let { vm ->
                            com.pocketagents.ui.settings.capabilities.AgentChangesPage(
                                state = cap ?: return@let,
                                onUndo = vm::undoAgentChange,
                                onSignIn = vm::signIn,
                                onRetry = vm::connect,
                                onDismissMessage = vm::dismissChangesMessages,
                            )
                        }
                        "agents" -> SettingsAgentsTabContent(onOpenAgent = onOpenAgent, modifier = Modifier.weight(1f))
                        "providers" -> SettingsProvidersPage(
                            uiState = uiState,
                            onSelectProvider = { id ->
                                selectedProviderId = id
                                currentSubpage = "provider"
                            },
                        )
                        "provider" -> SettingsProviderDetailPage(
                            providerId = selectedProviderId ?: "gemini",
                            providerState = uiState.providers.firstOrNull { it.provider == selectedProviderId },
                            isLoading = uiState.isLoading,
                            onTestAndSave = { key ->
                                onTestAndSaveProvider(selectedProviderId ?: "gemini", key, null)
                            },
                            onRemoveKey = {
                                onRemoveProviderKey(selectedProviderId ?: "gemini")
                            },
                        )
                        "groups" -> SettingsGroupsPage(
                            uiState = uiState,
                            onSelectGroup = { id ->
                                selectedGroupId = id
                                currentSubpage = "group"
                            },
                        )
                        "group" -> SettingsGroupDetailPage(
                            groupId = selectedGroupId ?: "@fast",
                            groupState = uiState.modelGroups.firstOrNull { it.id == selectedGroupId },
                            isSaving = uiState.groupsSaving,
                            configuredProviders = uiState.providers.filter { it.configured }.map { it.provider }.toSet(),
                            onSaveOrder = { order ->
                                onSaveModelGroupOrder(selectedGroupId ?: "@fast", order)
                            },
                            onResetOrder = {
                                onResetModelGroupOrder(selectedGroupId ?: "@fast")
                            },
                        )
                        "tools" -> SettingsToolsPage(
                            uiState = uiState,
                            onToggleTool = onToggleTool,
                            onSelectTool = { id ->
                                selectedToolId = id
                                currentSubpage = "tool"
                            },
                        )
                        "tool" -> SettingsToolDetailPage(
                            toolId = selectedToolId ?: "web_search",
                            toolState = uiState.tools.firstOrNull { it.id == selectedToolId },
                            onToggleTool = onToggleTool,
                            onUpdateConfig = onUpdateToolConfig,
                            onBack = back,
                        )
                        "diagnostics" -> SettingsDiagnosticsPage(
                            uiState = uiState,
                            onRefresh = onRefresh,
                        )
                        "browser" -> SettingsBrowserPage(
                            uiState = uiState,
                            onClearSpace = onClearBrowserSpace,
                            onClearAllData = onClearAllBrowserData,
                            onSaveHttpHosts = onSaveBrowserHttpHosts,
                            onRetryCapabilities = onRetryBrowserCapabilities,
                        )
                        "accounts" -> com.pocketagents.ui.accounts.SettingsAccountsPage()
                        in com.pocketagents.ui.backup.BACKUP_PAGES -> backupVm?.let { vm ->
                            val backupState by vm.state.collectAsStateWithLifecycle()
                            BackupPages(currentSubpage!!, backupState, vm) { currentSubpage = it }
                        }
                        "remote" -> com.pocketagents.ui.remote.RemoteAccessRoute(
                            selectedTtlMs = remoteTtlMs,
                            onSelectTtl = { remoteTtlMs = it },
                        )
                        "assist" -> com.pocketagents.ui.assist.WritingAssistPage(assistState, onOpen = { currentSubpage = it })
                        "assist-model" -> com.pocketagents.ui.assist.WritingAssistModelPage(assistState,
                            onOpenProviders = { currentSubpage = "providers" })
                        "assist-access" -> com.pocketagents.ui.assist.WritingAssistAccessPage(assistState, onBack = { currentSubpage = "assist" })
                        "assist-apps" -> com.pocketagents.ui.assist.WritingAssistAppsPage(assistState)
                        "skill-add" -> { val vm = capVm; if (vm != null && cap != null) {
                            LaunchedEffect(cap.skillAdd.phase) {
                                if (cap.skillAdd.phase == com.pocketagents.ui.settings.capabilities.SkillAddPhase.DONE) {
                                    vm.finishSkillAdd(); currentSubpage = "skills"
                                }
                            }
                            com.pocketagents.ui.settings.capabilities.SkillAddPage(
                                state = cap,
                                onResolveLink = vm::resolveSkillLink,
                                onResolvePaste = vm::resolvePastedSkill,
                                onTogglePick = vm::toggleSkillPick,
                                onToggleAgent = vm::toggleSkillAddAgent,
                                onInstall = vm::installPickedSkills,
                                onBackToLink = vm::backToSkillLink,
                                onRetry = vm::connect,
                            )
                        } }
                        "skill" -> { val vm = capVm; val id = selectedSkillId; if (vm != null && cap != null && id != null) {
                            // Removed (here or elsewhere): return to the list instead of a dead page.
                            val gone = cap.skillsLoaded && cap.skill(id) == null && cap.skillDetail == null && !cap.skillDetailLoading
                            LaunchedEffect(gone) { if (gone) back() }
                            com.pocketagents.ui.settings.capabilities.SkillDetailPage(
                                state = cap,
                                skillId = id,
                                onToggle = { on -> vm.setSkillEnabled(id, on) },
                                onToggleAgent = { agentId, attach -> vm.setSkillAttached(id, agentId, attach) },
                                onCheckUpdate = { vm.checkSkillUpdate(id) },
                                onUpdate = { vm.updateSkill(id) },
                                onRollback = { v -> vm.rollbackSkill(id, v) },
                                onDelete = { vm.deleteSkill(id) },
                                onDismissMessage = vm::dismissSkillsMessages,
                                onRetry = vm::connect,
                            )
                        } }
                        "mcp-add" -> { val vm = capVm; if (vm != null && cap != null) {
                            LaunchedEffect(cap.mcpAdd.phase) {
                                if (cap.mcpAdd.phase == com.pocketagents.ui.settings.capabilities.McpAddPhase.DONE) {
                                    vm.finishServerAdd(); currentSubpage = mcpReturnPage ?: "mcp"
                                }
                            }
                            com.pocketagents.ui.settings.capabilities.McpAddPage(
                                state = cap,
                                onTest = vm::testServer,
                                onSave = vm::saveServer,
                                onToggleAgent = vm::toggleServerAddAgent,
                                onRetry = vm::connect,
                                aggregator = com.pocketagents.ui.settings.capabilities.CONNECTION_AGGREGATORS.firstOrNull { it.id == addAggregatorId },
                            )
                        } }
                        "connections" -> { val vm = capVm; if (vm != null && cap != null) {
                            com.pocketagents.ui.settings.capabilities.ConnectionsPage(
                                state = cap,
                                onConnect = vm::connectApp,
                                onOpenServer = { id -> selectedServerId = id; vm.openServer(id); mcpReturnPage = "abilities"; currentSubpage = "mcp-server" },
                                onOpenAccounts = { mcpReturnPage = "abilities"; currentSubpage = "accounts" },
                                onAddCustom = { a -> vm.startServerAdd(); addAggregatorId = a?.id; mcpReturnPage = "abilities"; currentSubpage = "mcp-add" },
                                onDismissMessage = vm::dismissMcpMessages,
                                onRetry = vm::connect,
                                phoneRows = {
                                    com.pocketagents.ui.settings.capabilities.ConnectionsPhoneRows(
                                        mail = cap.mail,
                                        onOpenCalendar = { currentSubpage = "conn-calendar" },
                                        onOpenMail = { vm.dismissMailMessages(); currentSubpage = "conn-mail" },
                                    )
                                },
                            )
                        } }
                        "conn-calendar" -> com.pocketagents.ui.settings.capabilities.CalendarConnectionPage()
                        "conn-mail" -> { val vm = capVm; if (vm != null && cap != null) {
                            com.pocketagents.ui.settings.capabilities.MailConnectionPage(
                                state = cap,
                                onConnect = vm::connectMail,
                                onDisconnect = vm::disconnectMail,
                                onDismissMessage = vm::dismissMailMessages,
                                onRetry = vm::connect,
                            )
                        } }
                        "mcp-server" -> { val vm = capVm; val id = selectedServerId; if (vm != null && cap != null && id != null) {
                            val gone = cap.serversLoaded && cap.server(id) == null
                            LaunchedEffect(gone) { if (gone) back() }
                            com.pocketagents.ui.settings.capabilities.McpServerPage(
                                state = cap,
                                serverId = id,
                                onToggle = { on -> vm.setServerEnabled(id, on) },
                                onTest = { vm.probe(id) },
                                onToggleTool = { tool, allow -> vm.setToolAllowed(id, tool, allow) },
                                onToggleAgent = { agentId, attach -> vm.setServerAttached(id, agentId, attach) },
                                onReplaceToken = { token -> vm.replaceToken(id, token) },
                                onDelete = { vm.deleteServer(id) },
                                onDismissMessage = vm::dismissMcpMessages,
                                onRetry = vm::connect,
                                onSignIn = { vm.signIn(id) },
                                onSignOut = { vm.signOut(id) },
                            )
                        } }
                    }
                }
                }
            }
        }
    }
}

@Composable
private fun SettingsSubpageContainer(
    page: String,
    title: String,
    onBack: () -> Unit,
    scroll: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(
                    painter = painterResource(id = R.drawable.ms_arrow_back),
                    contentDescription = "Back",
                    tint = MaterialTheme.colorScheme.onSurface,
                )
            }
            Text(
                text = title,
                style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.padding(start = 8.dp),
            )
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.surfaceContainerHighest)
        if (scroll) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                content = content,
            )
        } else {
            Column(modifier = Modifier.weight(1f).fillMaxWidth(), content = content)
        }
    }
}

/** One navigation row of a Settings group: icon, title, line, chevron. */
@Composable
private fun SettingsNavRow(
    headline: String,
    supporting: String?,
    icon: Int,
    index: Int,
    count: Int,
    meta: String? = null,
    onClick: () -> Unit,
) {
    PaListItem(
        headline = headline,
        supporting = supporting,
        meta = meta,
        leading = { Icon(painter = painterResource(id = icon), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
        trailing = { Icon(painter = painterResource(id = R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
        index = index,
        count = count,
        onClick = onClick,
    )
}

@Composable
private fun SettingsSectionLabel(text: String) {
    Text(text = text, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
}

/**
 * Settings root (R5): no tabs. What an owner changes, most used first; rarely used rows under
 * Advanced. Providers and model groups are one Models page; skills, tools, apps, MCP and git
 * accounts are one Connections & abilities page.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SettingsGeneralContent(
    uiState: SettingsUiState,
    themePrefs: ThemePrefs,
    onUpdateThemePrefs: (ThemePrefs) -> Unit,
    onOpenSubpage: (String) -> Unit,
    onOpenUsage: () -> Unit,
) {
    val scrollState = rememberScrollState()
    val keyed = uiState.providers.count { it.configured }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scrollState)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        PaListGroup {
            SettingsNavRow("Models",
                if (keyed > 0) BranchesFormatPlural(keyed, "key") + " added · Fast uses ${firstKeyedProvider(uiState, "@fast")}" else "Free models, no key needed",
                R.drawable.ms_neurology, 0, 4) { onOpenSubpage("models") }
            SettingsNavRow("Connections & abilities", "Apps, phone, skills, tools and MCP servers",
                R.drawable.ms_extension, 1, 4) { onOpenSubpage("abilities") }
            SettingsNavRow("Agents", "Instructions, model and what each one may use",
                R.drawable.ms_smart_toy, 2, 4) { onOpenSubpage("agents") }
            SettingsNavRow("Usage & limits", "Tokens, cost, budgets and activity",
                R.drawable.ms_monitoring, 3, 4) { onOpenUsage() }
        }

        // Section: Appearance
        Text(
            text = stringResource(id = R.string.settings_sec_appearance),
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
        )
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                // Theme Mode
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "Theme",
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    PaButtonGroup(
                        options = listOf(
                            PaButtonGroupOption("system", "System"),
                            PaButtonGroupOption("light", "Light"),
                            PaButtonGroupOption("dark", "Dark"),
                        ),
                        selectedId = when (themePrefs.mode) {
                            ThemeMode.SYSTEM -> "system"
                            ThemeMode.LIGHT -> "light"
                            ThemeMode.DARK -> "dark"
                        },
                        onSelect = { id ->
                            val newMode = when (id) {
                                "light" -> ThemeMode.LIGHT
                                "dark" -> ThemeMode.DARK
                                else -> ThemeMode.SYSTEM
                            }
                            onUpdateThemePrefs(themePrefs.copy(mode = newMode))
                        },
                    )
                }

                // Accent Colour
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "Accent colour",
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    FlowRow(
                        modifier = Modifier.fillMaxWidth().selectableGroup(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val accents = listOf(
                            "spruce" to Color(0xFF2E6B56),
                            "ocean" to Color(0xFF1E6F9F),
                            "moss" to Color(0xFF5A7233),
                            "rose" to Color(0xFFB34A6E),
                            "iris" to Color(0xFF6B58A6),
                            "slate" to Color(0xFF4E6375),
                        )
                        accents.forEach { (accentId, color) ->
                            val isSelected = themePrefs.accentId == accentId
                            Box(
                                modifier = Modifier
                                    .size(48.dp)
                                    .clip(CircleShape)
                                    .background(color)
                                    .selectable(selected = isSelected, role = Role.RadioButton, onClick = { onUpdateThemePrefs(themePrefs.copy(accentId = accentId)) })
                                    .semantics { contentDescription = accentId.replaceFirstChar { it.uppercase() } }
                                    .then(
                                        if (isSelected) Modifier.border(3.dp, MaterialTheme.colorScheme.onSurface, CircleShape)
                                        else Modifier
                                    ),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (isSelected) {
                                    Icon(
                                        painter = painterResource(id = R.drawable.ms_check),
                                        contentDescription = "Selected",
                                        tint = Color.White,
                                        modifier = Modifier.size(PaIconSize.Button),
                                    )
                                }
                            }
                        }
                    }
                    Text(
                        text = themePrefs.accentId.replaceFirstChar { it.uppercase() },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        // Section: Advanced (rarely used)
        SettingsSectionLabel("Advanced")
        PaListGroup {
            SettingsNavRow("Backup & restore", "Export or import your workspace", R.drawable.ms_database, 0, 4) { onOpenSubpage("backup") }
            SettingsNavRow("Remote access", "Manage this phone from a computer with pa", R.drawable.ms_terminal, 1, 4) { onOpenSubpage("remote") }
            SettingsNavRow("Diagnostics", "Memory, database and uptime", R.drawable.ms_monitor_heart, 2, 4) { onOpenSubpage("diagnostics") }
            PaListItem(
                headline = "Version ${BuildConfig.VERSION_NAME}",
                supporting = "PocketAgents for Android",
                leading = { Icon(painter = painterResource(id = R.drawable.ms_info), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                index = 3,
                count = 4,
            )
        }
    }
}

private fun BranchesFormatPlural(n: Int, one: String): String = "$n ${if (n == 1) one else one + "s"}"

/** Models: the Fast and Pro order and the providers behind them, on one page. */
@Composable
private fun SettingsModelsPage(
    uiState: SettingsUiState,
    onSelectProvider: (String) -> Unit,
    onSelectGroup: (String) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
            text = "Agents pick Fast or Pro, not a model. Each tries the providers below in order until one answers; free ones work without a key.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        SettingsSectionLabel("Order")
        SettingsGroupsPage(uiState = uiState, onSelectGroup = onSelectGroup, showNote = false)
        SettingsSectionLabel("Providers")
        SettingsProvidersPage(uiState = uiState, onSelectProvider = onSelectProvider, showNote = false)
        Text("Keys stay in the Android Keystore and are never shown again.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** Connections & abilities, top: what agents can do. Apps and the phone follow (ConnectionsPage). */
@Composable
private fun SettingsAbilitiesRows(
    uiState: SettingsUiState,
    cap: com.pocketagents.ui.settings.capabilities.CapabilitiesUiState,
    onOpenSubpage: (String) -> Unit,
) {
    val toolsOn = uiState.tools.count { it.enabled && it.availability == Availability.AVAILABLE }
    SettingsSectionLabel("Abilities")
    PaListGroup {
        SettingsNavRow("Skills",
            if (cap.skillsLoaded) "${cap.skills.count { it.enabled }} on" else "Instructions an agent can follow",
            R.drawable.ms_extension, 0, 5) { onOpenSubpage("skills") }
        SettingsNavRow("Built-in tools", "$toolsOn on", R.drawable.ms_build, 1, 5) { onOpenSubpage("tools") }
        SettingsNavRow("Browser",
            when (uiState.browserMultiProfileSupport) {
                BrowserProfileSupport.SUPPORTED -> "${BranchesFormatPlural(uiState.browserSpaces.size, "space")} · ${BranchesFormatPlural(uiState.browserCookieDomains.size, "signed-in site")}"
                BrowserProfileSupport.UNSUPPORTED -> "Spaces unavailable on this WebView"
                else -> "Spaces and signed-in sites"
            },
            R.drawable.ms_language, 2, 5) { onOpenSubpage("browser") }
        SettingsNavRow("Writing assist",
            com.pocketagents.assist.WritingAssistPrefs(androidx.compose.ui.platform.LocalContext.current).let { p ->
                when {
                    p.modelLabel == null -> "Off · pick a model first"
                    !p.enabled -> "Off · ${p.modelLabel}"
                    else -> "On · ${p.modelLabel}"
                }
            },
            R.drawable.ms_stylus_note, 3, 5) { onOpenSubpage("assist") }
        // R6: every self-setup change an agent made, with Undo.
        SettingsNavRow("Changes made by agents",
            if (cap.agentChangesLoaded) {
                val open = cap.agentChanges.count { it.undoneAt == null }
                if (open == 1) "1 change you approved" else "$open changes you approved"
            } else "Skills, servers, tools and jobs agents added",
            R.drawable.ms_history, 4, 5) { onOpenSubpage("agent-changes") }
    }
}

/** Connections & abilities, bottom: every MCP server and the git accounts. */
@Composable
private fun SettingsAllServersRows(
    cap: com.pocketagents.ui.settings.capabilities.CapabilitiesUiState,
    onOpenMcp: () -> Unit,
    onOpenAccounts: () -> Unit,
) {
    SettingsSectionLabel("All servers and accounts")
    PaListGroup {
        SettingsNavRow("MCP servers",
            if (cap.serversLoaded) "${cap.remoteServers.count { it.enabled }} on" else "Every server agents can use",
            R.drawable.ms_hub, 0, 2) { onOpenMcp() }
        SettingsNavRow("Git accounts", "GitHub and other git hosts", R.drawable.ms_login, 1, 2) { onOpenAccounts() }
    }
}

@Composable
private fun SettingsProvidersPage(
    uiState: SettingsUiState,
    onSelectProvider: (String) -> Unit,
    showNote: Boolean = true,
) {
    // Free providers work without a key, so they are always listed as ready.
    val configured = uiState.providers.filter { it.configured || it.provider in KEYLESS_PROVIDERS }
    var adding by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (showNote) Text(
            text = "Keys stay in the Android Keystore. Model groups skip providers without a key.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Box {
            Button(onClick = { adding = true }) { Text("Add a provider") }
            DropdownMenu(expanded = adding, onDismissRequest = { adding = false }) {
                SUPPORTED_PROVIDER_LABELS.filterKeys { id -> configured.none { it.provider == id } }.forEach { (id, label) ->
                    DropdownMenuItem(
                        text = {
                            Column {
                                Text(label)
                                Text(if (id in KEYLESS_PROVIDERS) "Free without a key; a key raises limits" else "Needs your API key",
                                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        },
                        onClick = { adding = false; onSelectProvider(id) },
                    )
                }
            }
        }
        PaListGroup {
            configured.forEachIndexed { index, providerState ->
                PaListItem(
                    headline = providerState.label,
                    supporting = when {
                        providerState.configured -> "Key added and checked"
                        providerState.provider in KEYLESS_PROVIDERS -> "Free · works without a key"
                        else -> "No key"
                    },
                    leading = {
                        Icon(
                            painter = painterResource(
                                id = if (providerState.configured || providerState.provider in KEYLESS_PROVIDERS) R.drawable.ms_key else R.drawable.ms_key_off,
                            ),
                            contentDescription = null,
                            tint = if (providerState.configured || providerState.provider in KEYLESS_PROVIDERS) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    },
                    trailing = {
                        Icon(
                            painter = painterResource(id = R.drawable.ms_chevron_right),
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    },
                    index = index,
                    count = configured.size,
                    onClick = { onSelectProvider(providerState.provider) },
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SettingsProviderDetailPage(
    providerId: String,
    providerState: ProviderSettingsState?,
    isLoading: Boolean,
    onTestAndSave: (String) -> Unit,
    onRemoveKey: () -> Unit,
) {
    var apiKeyText by remember(providerId) { mutableStateOf("") }
    var confirmRemove by rememberSaveable { mutableStateOf(false) }
    val isConfigured = providerState?.configured == true

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = if (isConfigured) MaterialTheme.colorScheme.surfaceContainerLow else MaterialTheme.colorScheme.surfaceContainerHighest,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(
                modifier = Modifier.padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(
                    painter = painterResource(
                        id = if (isConfigured) R.drawable.ms_verified else R.drawable.ms_key_off,
                    ),
                    contentDescription = null,
                    tint = if (isConfigured) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Column {
                    Text(
                        text = if (isConfigured) "Key added and checked" else "No key yet",
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = buildString {
                            if (!isConfigured && providerId in KEYLESS_PROVIDERS) append("Works without a key. A key raises your limits. ")
                            PROVIDER_KEY_SITES[providerId]?.let { append("Get a key at $it. ") }
                            append("The key is checked with the provider, then kept in the Android Keystore.")
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        OutlinedTextField(
            value = apiKeyText,
            onValueChange = { apiKeyText = it },
            label = { Text(if (isConfigured) "Replace key" else "API key") },
            placeholder = { Text("Paste a key") },
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            enabled = !isLoading,
        )

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Button(
                onClick = {
                    val key = apiKeyText.trim()
                    apiKeyText = "" // immediately clear input per key hygiene gate
                    onTestAndSave(key)
                },
                enabled = apiKeyText.isNotBlank() && !isLoading,
                modifier = Modifier,
            ) {
                if (isLoading) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = MaterialTheme.colorScheme.onPrimary,
                    )
                    Spacer(Modifier.width(8.dp))
                    Text("Checking…")
                } else {
                    Text("Check and save")
                }
            }

            if (isConfigured) {
                if (confirmRemove) {
                    Button(
                        onClick = {
                            confirmRemove = false
                            onRemoveKey()
                        },
                        colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
                    ) {
                        Text("Confirm remove")
                    }
                } else {
                    OutlinedButton(
                        onClick = { confirmRemove = true },
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                    ) {
                        Text("Remove key")
                    }
                }
            }
        }

        // Outcome of the last check, next to the button (not at the top of the screen).
        val outcome = providerState?.message?.takeUnless { it in listOf("missing", "configured", "saving…") }
        if (outcome != null && !isLoading) {
            val saved = outcome == "saved"
            Text(
                text = if (saved) "Saved. Agents can use ${providerState.label} now." else outcome,
                style = MaterialTheme.typography.bodyMedium,
                color = if (saved) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
    }
}

@Composable
private fun SettingsGroupsPage(
    uiState: SettingsUiState,
    onSelectGroup: (String) -> Unit,
    showNote: Boolean = true,
) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (showNote) Text(
            text = "Agents pick a group, not a model. Each group tries providers in order until one answers.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        PaListGroup {
            val fastFirst = firstKeyedProvider(uiState, "@fast")
            val proFirst = firstKeyedProvider(uiState, "@reasoning")

            PaListItem(
                headline = "Fast",
                supporting = "Quick replies, tries free models first\nFirst with a key: $fastFirst",
                leading = {
                    Icon(
                        painter = painterResource(id = R.drawable.ms_bolt),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                    )
                },
                trailing = {
                    Icon(
                        painter = painterResource(id = R.drawable.ms_chevron_right),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
                index = 0,
                count = 2,
                onClick = { onSelectGroup("@fast") },
            )

            PaListItem(
                headline = "Pro",
                supporting = "Deeper reasoning for planning and coding\nFirst with a key: $proFirst",
                leading = {
                    Icon(
                        painter = painterResource(id = R.drawable.ms_psychology),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.secondary,
                    )
                },
                trailing = {
                    Icon(
                        painter = painterResource(id = R.drawable.ms_chevron_right),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
                index = 1,
                count = 2,
                onClick = { onSelectGroup("@reasoning") },
            )
        }
    }
}

@Composable
internal fun SettingsGroupDetailPage(
    groupId: String,
    groupState: ModelGroupSettingsState?,
    isSaving: Boolean,
    configuredProviders: Set<String>,
    onSaveOrder: (List<String>) -> Unit,
    onResetOrder: () -> Unit,
) {
    val defaultList = remember(groupState) {
        groupState?.candidates?.map { it.provider } ?: listOf("opencode", "kilo", "gemini", "nvidia", "groq", "openrouter")
    }
    var orderDraft by remember(groupState) { mutableStateOf(defaultList) }

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text(
            text = "Tried top to bottom. Providers without a key are skipped.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        PaListGroup {
            orderDraft.forEachIndexed { index, providerId ->
                val hasKey = providerId in configuredProviders
                val candidate = groupState?.candidates?.firstOrNull { it.provider == providerId }
                val modelName = candidate?.model ?: "Catalog not loaded"

                Surface(
                    shape = groupItemShape(index, orderDraft.size),
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            text = "${index + 1}",
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Column(Modifier.weight(1f)) {
                            Text(
                                text = SUPPORTED_PROVIDER_LABELS[providerId] ?: providerId,
                                style = MaterialTheme.typography.titleSmall,
                                color = if (hasKey) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(
                                text = modelName,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            if (!hasKey) Text("No key", style = MaterialTheme.typography.labelSmall)
                        }
                        IconButton(
                            onClick = {
                                if (index > 0) {
                                    val list = orderDraft.toMutableList()
                                    val tmp = list[index]
                                    list[index] = list[index - 1]
                                    list[index - 1] = tmp
                                    orderDraft = list
                                }
                            },
                            enabled = index > 0 && !isSaving,
                        ) {
                            Icon(
                                painter = painterResource(id = R.drawable.ms_arrow_upward),
                                contentDescription = "Move ${SUPPORTED_PROVIDER_LABELS[providerId] ?: providerId} up",
                                tint = if (index > 0) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.surfaceContainerHighest,
                            )
                        }
                        IconButton(
                            onClick = {
                                if (index < orderDraft.size - 1) {
                                    val list = orderDraft.toMutableList()
                                    val tmp = list[index]
                                    list[index] = list[index + 1]
                                    list[index + 1] = tmp
                                    orderDraft = list
                                }
                            },
                            enabled = index < orderDraft.size - 1 && !isSaving,
                        ) {
                            Icon(
                                painter = painterResource(id = R.drawable.ms_arrow_downward),
                                contentDescription = "Move ${SUPPORTED_PROVIDER_LABELS[providerId] ?: providerId} down",
                                tint = if (index < orderDraft.size - 1) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.surfaceContainerHighest,
                            )
                        }
                    }
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.End,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = { onResetOrder() }, enabled = !isSaving) {
                Text("Reset to default")
            }
            Spacer(Modifier.width(8.dp))
            Button(
                onClick = { onSaveOrder(orderDraft) },
                enabled = !isSaving && groupState != null,
            ) {
                Text(if (isSaving) "Saving…" else "Save order")
            }
        }
    }
}

@Composable
private fun SettingsToolsPage(
    uiState: SettingsUiState,
    onToggleTool: (String, Boolean) -> Unit,
    onSelectTool: (String) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
            text = "Shell and coding agents unlock when you pair a server.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        val builtInTools = listOf(
            Triple("web_search", "Web search", "Brave, Tavily or DuckDuckGo"),
            Triple("memory_search", "Memory search", "Search notes on this phone"),
            Triple("device_health", "Device health", "Battery, storage and memory use"),
            Triple("shell_exec", "Shell", "Runs commands (needs paired server)"),
            Triple("cli_agent", "Coding agents", "OpenCode and Kilo (needs paired server)"),
        )

        PaListGroup {
            builtInTools.forEachIndexed { index, (id, label, desc) ->
                val toolState = uiState.tools.firstOrNull { it.id == id }
                val isAvailable = toolState?.availability != Availability.UNSUPPORTED
                val isEnabled = toolState?.enabled == true && isAvailable

                PaListItem(
                    headline = label,
                    supporting = desc,
                    leading = {
                        Icon(
                            painter = painterResource(
                                id = when (id) {
                                    "web_search" -> R.drawable.ms_travel_explore
                                    "memory_search" -> R.drawable.ms_neurology
                                    "device_health" -> R.drawable.ms_monitor_heart
                                    "shell_exec" -> R.drawable.ms_terminal
                                    else -> R.drawable.ms_code
                                },
                            ),
                            contentDescription = null,
                            tint = if (isAvailable) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    },
                    trailing = {
                        Switch(
                            checked = isEnabled,
                            onCheckedChange = { checked -> onToggleTool(id, checked) },
                            enabled = isAvailable,
                        )
                    },
                    index = index,
                    count = builtInTools.size,
                    onClick = if (id in listOf("web_search", "memory_search")) { { onSelectTool(id) } } else null,
                )
            }
        }
    }
}

@Composable
internal fun SettingsToolDetailPage(
    toolId: String,
    toolState: ToolSettingsState?,
    onToggleTool: (String, Boolean) -> Unit,
    onUpdateConfig: (String, JSONObject, Long) -> Unit,
    onBack: () -> Unit,
) {
    var selectedOption by remember(toolState) {
        val opt = when (val cfg = toolState?.config) {
            is ToolConfig.WebSearch -> cfg.provider.name.lowercase()
            is ToolConfig.MemorySearch -> cfg.mode.name.lowercase()
            else -> "auto"
        }
        mutableStateOf(opt)
    }

    // Choices save as soon as they are picked, like the switch: one action, no second Save.
    fun choose(key: String) {
        if (key == selectedOption) return
        selectedOption = key
        val patch = JSONObject().apply { put(if (toolId == "web_search") "provider" else "mode", key) }
        onUpdateConfig(toolId, patch, toolState?.revision ?: 0L)
    }

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(
                modifier = Modifier.padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(
                    painter = painterResource(
                        id = if (toolId == "web_search") R.drawable.ms_travel_explore else R.drawable.ms_neurology,
                    ),
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                )
                Column(Modifier.weight(1f)) {
                    Text(
                        text = if (toolId == "web_search") "Web search" else "Memory search",
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = if (toolId == "web_search") "Search the web using search APIs" else "Search stored memory notes",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Switch(
                    checked = toolState?.enabled == true,
                    onCheckedChange = { checked -> onToggleTool(toolId, checked) },
                )
            }
        }

        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = if (toolId == "web_search") "Search provider" else "Search mode",
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.weight(1f),
            )
            val status = when (toolState?.saveState) {
                SaveState.SAVING -> "Saving…"
                SaveState.ERROR -> "Not saved"
                SaveState.IDLE -> if ((toolState.revision) > 0) "Saved" else null
                else -> null
            }
            status?.let {
                Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            }
        }

        val options = if (toolId == "web_search") {
            listOf("auto" to "Automatic", "brave" to "Brave", "tavily" to "Tavily", "duckduckgo" to "DuckDuckGo")
        } else {
            listOf("local" to "Local", "fts" to "Keyword (FTS)", "semantic" to "Semantic")
        }

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            options.forEach { (key, label) ->
                FilterChip(
                    selected = selectedOption == key,
                    onClick = { choose(key) },
                    label = { Text(label) },
                )
            }
        }

        if (toolId == "web_search") com.pocketagents.ui.settings.WebSearchKeysSection()
    }
}

@Composable
private fun SettingsDiagnosticsPage(
    uiState: SettingsUiState,
    onRefresh: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        val snapshot = uiState.healthSnapshot
        val memMb = if (snapshot != null && snapshot.runtimeRssBytes > 0) {
            String.format("%.1f MB", snapshot.runtimeRssBytes / (1024.0 * 1024.0))
        } else {
            "Unavailable"
        }
        val dbMb = if (snapshot != null && snapshot.dbSizeBytes > 0) {
            String.format("%.1f MB", snapshot.dbSizeBytes / (1024.0 * 1024.0))
        } else {
            "Unavailable"
        }
        val uptimeSec = snapshot?.uptimeSec?.toLong()

        PaListGroup {
            PaListItem(
                headline = "Memory in use",
                supporting = memMb,
                leading = {
                    Icon(
                        painter = painterResource(id = R.drawable.ms_memory),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
                index = 0,
                count = 4,
            )
            PaListItem(
                headline = "Database",
                supporting = dbMb,
                leading = {
                    Icon(
                        painter = painterResource(id = R.drawable.ms_database),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
                index = 1,
                count = 4,
            )
            PaListItem(
                headline = "Uptime",
                supporting = uptimeSec?.let { "$it seconds" } ?: "Unavailable",
                leading = {
                    Icon(
                        painter = painterResource(id = R.drawable.ms_schedule),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
                index = 2,
                count = 4,
            )
            PaListItem(
                headline = "Android ${android.os.Build.VERSION.RELEASE}",
                supporting = "PocketAgents",
                leading = {
                    Icon(
                        painter = painterResource(id = R.drawable.ms_android),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
                index = 3,
                count = 4,
            )
        }

        Text(
            text = "Latest numbers from your agents. Values that are not available say so.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Button(
            onClick = onRefresh,
            colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHighest, contentColor = MaterialTheme.colorScheme.onSurface),
        ) {
            Icon(
                painter = painterResource(id = R.drawable.ms_refresh),
                contentDescription = null,
                modifier = Modifier.size(PaIconSize.Inline),
            )
            Spacer(Modifier.width(8.dp))
            Text("Refresh")
        }

        // Developer: inspect agent pages from a computer (chrome://inspect over adb).
        val context = androidx.compose.ui.platform.LocalContext.current
        var inspect by remember { mutableStateOf(com.pocketagents.browser.BrowserDebugPrefs.inspectable(context)) }
        PaListGroup {
            PaListItem(
                headline = "Inspect agent browser from a computer",
                supporting = "Chrome on a computer connected with USB debugging can see and debug pages agents open (chrome://inspect). Turn off when done. Applies the next time the browser starts.",
                index = 0,
                count = 1,
                trailing = {
                    Switch(
                        checked = inspect,
                        onCheckedChange = {
                            inspect = it
                            com.pocketagents.browser.BrowserDebugPrefs.setInspectable(context, it)
                        },
                    )
                },
                onClick = {
                    inspect = !inspect
                    com.pocketagents.browser.BrowserDebugPrefs.setInspectable(context, inspect)
                },
            )
        }
    }
}


private val CAPABILITY_PAGES = setOf("abilities", "agent-changes", "skills", "mcp", "skill-add", "skill", "mcp-add", "mcp-server", "connections", "conn-calendar", "conn-mail")

/** Stateless Skills tab body (previews/tests). The live tab is wired in [SettingsScreen]. */
@Composable
fun SettingsSkillsTabContent(
    modifier: Modifier = Modifier,
    state: com.pocketagents.ui.settings.capabilities.CapabilitiesUiState =
        com.pocketagents.ui.settings.capabilities.CapabilitiesUiState(connection = "connected", skillsLoaded = true),
) {
    com.pocketagents.ui.settings.capabilities.SkillsTabContent(state, onAdd = {}, onOpen = {}, onToggle = { _, _ -> }, onRetry = {}, onDismissMessage = {}, modifier = modifier)
}

/** Stateless MCP tab body (previews/tests). The live tab is wired in [SettingsScreen]. */
@Composable
fun SettingsMcpTabContent(
    modifier: Modifier = Modifier,
    state: com.pocketagents.ui.settings.capabilities.CapabilitiesUiState =
        com.pocketagents.ui.settings.capabilities.CapabilitiesUiState(connection = "connected", serversLoaded = true),
) {
    com.pocketagents.ui.settings.capabilities.McpTabContent(state, onAdd = {}, onOpen = {}, onToggle = { _, _ -> }, onRefresh = {}, onRetry = {}, onDismissMessage = {}, modifier = modifier)
}

@Composable
fun SettingsAgentsTabContent(
    onOpenAgent: (String) -> Unit,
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

    if (state.error != null || state.isLoading || state.agents.isEmpty()) {
        Text(state.error ?: if (state.isLoading) "Loading agents…" else "No agents loaded yet. They appear once your agents have started.",
            modifier = modifier.padding(24.dp))
    } else SettingsAgentsList(state.agents, onOpenAgent, modifier)
}

@Composable
internal fun SettingsAgentsList(
    displayAgents: List<AgentItem>,
    onOpenAgent: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier = modifier.fillMaxSize().padding(horizontal = 24.dp, vertical = 16.dp)) {
        LazyColumn(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(displayAgents, key = { it.id }) { agent ->
                Surface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onOpenAgent(agent.id) },
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                    shape = RoundedCornerShape(8.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        AgentAvatarBadge(avatarFor(agent), 40.dp)
                        Spacer(Modifier.width(16.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = agent.name,
                                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            Spacer(Modifier.height(2.dp))
                            val modeStr = when (agent.approvalMode) {
                                "plan_only" -> "Plan only"
                                "accept_edits" -> "Accept edits"
                                else -> "Ask first"
                            }
                            Text(
                                text = "$modeStr · ${if (runCatching { JSONObject(agent.configJson).optString("modelGroup") }.getOrNull() in setOf("@reasoning", "@pro")) "Pro" else "Fast"} models",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Icon(
                            painter = painterResource(id = R.drawable.ms_chevron_right),
                            contentDescription = "Edit agent",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(PaIconSize.Button),
                        )
                    }
                }
            }
        }

        Spacer(Modifier.height(8.dp))
        Text(
            text = "The same settings open from a chat by tapping the agent's name.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(vertical = 4.dp),
        )
    }
}

@Composable
private fun SettingsPlaceholderContent(
    title: String,
    description: String,
    actionLabel: String,
    onAction: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            painter = painterResource(id = R.drawable.ms_extension),
            contentDescription = null,
            tint = MaterialTheme.colorScheme.primary,
            modifier = Modifier.size(PaIconSize.Display),
        )
        Spacer(Modifier.height(16.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
            color = MaterialTheme.colorScheme.onSurface,
        )
        Spacer(Modifier.height(8.dp))
        Text(
            text = description,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
        )
        Spacer(Modifier.height(24.dp))
        Button(onClick = onAction) {
            Text(actionLabel)
        }
    }
}

@Composable
fun SettingsProvidersPreview(uiState: SettingsUiState) {
    SettingsSubpageContainer(page = "providers", title = "Providers", onBack = {}) {
        SettingsProvidersPage(uiState = uiState, onSelectProvider = {})
    }
}

@Composable
fun SettingsProviderDetailPreview(providerId: String, providerState: ProviderSettingsState?) {
    SettingsSubpageContainer(page = "provider", title = SUPPORTED_PROVIDER_LABELS[providerId] ?: "Provider", onBack = {}) {
        SettingsProviderDetailPage(
            providerId = providerId,
            providerState = providerState,
            isLoading = false,
            onTestAndSave = {},
            onRemoveKey = {},
        )
    }
}

@Composable
fun SettingsGroupsPreview(uiState: SettingsUiState) {
    SettingsSubpageContainer(page = "groups", title = "Model groups", onBack = {}) {
        SettingsGroupsPage(uiState = uiState, onSelectGroup = {})
    }
}

@Composable
fun SettingsToolsPreview(uiState: SettingsUiState) {
    SettingsSubpageContainer(page = "tools", title = "Built-in tools", onBack = {}) {
        SettingsToolsPage(uiState = uiState, onToggleTool = { _, _ -> }, onSelectTool = {})
    }
}

@Composable
fun SettingsDiagnosticsPreview(uiState: SettingsUiState) {
    SettingsSubpageContainer(page = "diagnostics", title = "Diagnostics", onBack = {}) {
        SettingsDiagnosticsPage(uiState = uiState, onRefresh = {})
    }
}

private fun firstKeyedProvider(uiState: SettingsUiState, groupId: String): String {
    val configured = uiState.providers.filter { it.configured }.map { it.provider }.toSet()
    val group = uiState.modelGroups.firstOrNull { it.id == groupId }
    val first = group?.candidates?.firstOrNull { it.provider in configured }?.provider
    return first?.let { SUPPORTED_PROVIDER_LABELS[it] ?: it } ?: "no key yet"
}

private fun toolLabel(id: String): String = when (id) {
    "web_search" -> "Web search"
    "memory_search" -> "Memory search"
    "device_health" -> "Device health"
    "shell_exec" -> "Shell"
    "cli_agent" -> "Coding agents"
    else -> id
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SettingsBrowserPage(
    uiState: SettingsUiState,
    onClearSpace: (String) -> Unit,
    onClearAllData: () -> Unit,
    onSaveHttpHosts: (List<String>) -> Unit,
    onRetryCapabilities: () -> Unit = {},
) {
    val multiProfileSupported = uiState.browserMultiProfileSupport
    val capability = browserCapabilityCopy(uiState)
    val spaces = uiState.browserSpaces
    val cookieDomains = uiState.browserCookieDomains
    var httpHosts: MutableList<String> = uiState.browserHttpHosts.toMutableList()
    var httpHostsDraft by remember { mutableStateOf<MutableList<String>>(httpHosts) }
    var httpHostsEditing by remember { mutableStateOf(false) }
    var newHostInput by remember { mutableStateOf("") }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        // Multi-profile support status
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = when (multiProfileSupported) {
                BrowserProfileSupport.SUPPORTED -> MaterialTheme.colorScheme.surfaceContainerLow
                BrowserProfileSupport.UNSUPPORTED -> MaterialTheme.colorScheme.surfaceContainerHighest
                else -> MaterialTheme.colorScheme.surfaceContainerLow
            },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (capability.checking) {
                        CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 2.dp)
                    } else Icon(
                        painter = painterResource(
                            id = when {
                                multiProfileSupported == BrowserProfileSupport.SUPPORTED -> R.drawable.ms_verified
                                multiProfileSupported == BrowserProfileSupport.UNSUPPORTED || uiState.browserCapabilityError != null -> R.drawable.ms_error
                                else -> R.drawable.ms_info
                            }
                        ),
                        contentDescription = null,
                        tint = when {
                            multiProfileSupported == BrowserProfileSupport.SUPPORTED -> MaterialTheme.colorScheme.primary
                            multiProfileSupported == BrowserProfileSupport.UNSUPPORTED || uiState.browserCapabilityError != null -> MaterialTheme.colorScheme.error
                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                    Column(Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite }) {
                        Text(
                            text = capability.title,
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        Text(
                            text = capability.body,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                if (capability.canRetry) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = onRetryCapabilities, modifier = Modifier.heightIn(min = 48.dp)) {
                            Text("Retry")
                        }
                    }
                }
            }
        }

        // Spaces list
        if (multiProfileSupported == BrowserProfileSupport.SUPPORTED) {
            Text(
                text = "Spaces",
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.primary,
            )
            if (spaces.isEmpty()) {
                Text(
                    text = "No spaces created yet. Spaces are created when agents use the browser.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                PaListGroup {
                    spaces.forEachIndexed { index, space ->
                        PaListItem(
                            headline = space.label,
                            supporting = if (space.lastUsed > 0) {
                                val date = java.util.Date(space.lastUsed)
                                "Last used: ${android.text.format.DateFormat.format("yyyy-MM-dd HH:mm", date)}"
                            } else {
                                "Never used"
                            },
                            leading = {
                                Icon(
                                    painter = painterResource(
                                        id = when {
                                            space.name == "owner" -> R.drawable.ms_smartphone
                                            space.isEphemeral -> R.drawable.ms_schedule
                                            else -> R.drawable.ms_verified
                                        }
                                    ),
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            },
                            trailing = {
                                if (space.isEphemeral || space.name != "owner") {
                                    OutlinedButton(
                                        onClick = { onClearSpace(space.name) },
                                        enabled = !uiState.browserSpacesSaving,
                                    ) {
                                        Text("Clear")
                                    }
                                } else {
                                    Icon(
                                        painter = painterResource(id = R.drawable.ms_shield),
                                        contentDescription = "Owner space cannot be cleared",
                                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            },
                            index = index,
                            count = spaces.size,
                        )
                    }
                }
            }
        } else if (multiProfileSupported == BrowserProfileSupport.UNSUPPORTED) {
            Text(
                text = "Spaces need Android System WebView 124 or newer. Browsing still works in the shared owner space.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        // Owner browsing: sign in to sites yourself, in the space agents use by default.
        val browserContext = androidx.compose.ui.platform.LocalContext.current
        Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerLow, modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Sign in to sites", style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold))
                Text(
                    "Open the browser yourself and sign in, for example to LinkedIn or Reddit. Agents that browse use the same signed-in session; they never see your password.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                com.pocketagents.ui.components.PaButton(
                    label = "Open browser",
                    onClick = { browserContext.startActivity(com.pocketagents.browser.BrowserActivity.ownerIntent(browserContext)) },
                    height = 48.dp,
                )
            }
        }

        // Signed-in sites (cookie domains for owner space)
        Text(
            text = "Signed-in sites (owner space)",
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
        )
        if (cookieDomains.isEmpty()) {
            Text(
                text = "No cookie domains recorded. Domains appear here after agents visit sites with cookies.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else {
            PaListGroup {
                cookieDomains.forEachIndexed { index, domain ->
                    PaListItem(
                        headline = domain.domain,
                        supporting = if (domain.lastUsed > 0) {
                            val date = java.util.Date(domain.lastUsed)
                            "Last used: ${android.text.format.DateFormat.format("yyyy-MM-dd HH:mm", date)}"
                        } else {
                            "Never used"
                        },
                        leading = {
                            Icon(
                                painter = painterResource(id = R.drawable.ms_casino),
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        },
                        index = index,
                        count = cookieDomains.size,
                    )
                }
            }
        }

        // Allowed http sites editor
        Text(
            text = "Allowed http sites",
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
        )
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    text = "Plain HTTP is blocked by default. Add hostnames (e.g., example.com) to allow them for browser tasks.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (httpHostsDraft.isEmpty()) {
                    Text(
                        text = "No http hosts allowed yet.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    PaListGroup {
                        httpHostsDraft.forEachIndexed { index, host ->
                            PaListItem(
                                headline = host,
                                leading = {
                                    Icon(
                                        painter = painterResource(id = R.drawable.ms_add_link),
                                        contentDescription = null,
                                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                },
                                trailing = {
                                    IconButton(
                                        onClick = {
                                            httpHostsDraft = httpHostsDraft.filterNot { it == host }.toMutableList()
                                        },
                                        enabled = !uiState.browserHttpHostsSaving,
                                    ) {
                                        Icon(
                                            painter = painterResource(id = R.drawable.ms_delete),
                                            contentDescription = "Remove $host",
                                            tint = MaterialTheme.colorScheme.error,
                                        )
                                    }
                                },
                                index = index,
                                count = httpHostsDraft.size,
                            )
                        }
                    }
                }
                if (httpHostsEditing) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedTextField(
                            value = newHostInput,
                            onValueChange = { newHostInput = it },
                            label = { Text("Hostname (e.g., example.com)") },
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            singleLine = true,
                            enabled = !uiState.browserHttpHostsSaving,
                        )
Button(
                                onClick = {
                                    val host = newHostInput.trim().lowercase()
                                    if (host.isNotBlank() && host !in httpHostsDraft) {
                                        httpHostsDraft = (httpHostsDraft + host).toMutableList()
                                        newHostInput = ""
                                    }
                                },
                            enabled = newHostInput.trim().isNotBlank() && !uiState.browserHttpHostsSaving,
                        ) {
                            Text("Add")
                        }
                    }
                } else {
                    Button(
                        onClick = { httpHostsEditing = true },
                        colors = ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                            contentColor = MaterialTheme.colorScheme.onSurface,
                        ),
                    ) {
                        Icon(
                            painter = painterResource(id = R.drawable.ms_add),
                            contentDescription = null,
                            modifier = Modifier.size(PaIconSize.Inline),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text("Add http host")
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = { httpHostsEditing = false; httpHostsDraft = httpHosts.toMutableList() }, enabled = !uiState.browserHttpHostsSaving) {
                        Text("Cancel")
                    }
                    Spacer(Modifier.width(8.dp))
                    Button(
                        onClick = {
                            onSaveHttpHosts(httpHostsDraft)
                            httpHosts = httpHostsDraft.toMutableList()
                            httpHostsEditing = false
                        },
                        enabled = !uiState.browserHttpHostsSaving,
                    ) {
                        Text(if (uiState.browserHttpHostsSaving) "Saving…" else "Save")
                    }
                }
            }
        }

        // Clear all browser data
        Text(
            text = "Danger zone",
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.error,
        )
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.errorContainer,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    text = "Clear all browser data",
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onErrorContainer,
                )
                Text(
                    text = "This removes all cookies, cache, spaces, and the http allowlist. Cannot be undone.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onErrorContainer,
                )
                Button(
                    onClick = onClearAllData,
                    enabled = !uiState.browserSpacesSaving,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) {
                    if (uiState.browserSpacesSaving) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp,
                            color = MaterialTheme.colorScheme.onError,
                        )
                        Spacer(Modifier.width(8.dp))
                        Text("Clearing…")
                    } else {
                        Text("Clear all browser data")
                    }
                }
            }
        }

        // Error display
        uiState.browserError?.let { error ->
            Text(
                text = error,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.fillMaxWidth().padding(16.dp),
            )
        }
    }
}
