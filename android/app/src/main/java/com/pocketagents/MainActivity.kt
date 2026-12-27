package com.pocketagents

import android.Manifest
import com.pocketagents.ui.theme.PaType
import androidx.compose.ui.res.painterResource
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.compose.ui.res.pluralStringResource
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.ShortNavigationBar
import androidx.compose.material3.ShortNavigationBarArrangement
import androidx.compose.material3.ShortNavigationBarItem
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.key
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarResult
import kotlinx.coroutines.launch
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.pocketagents.supervisor.PauseManager
import com.pocketagents.supervisor.SupervisorService
import com.pocketagents.ui.BrowserScreen
import com.pocketagents.ui.BrowserViewModel
import com.pocketagents.ui.ChatAgentSync
import com.pocketagents.ui.ChatScreen
import com.pocketagents.ui.chatAgentSync
import com.pocketagents.ui.ChatViewModel
import com.pocketagents.ui.HealthSnapshot
import com.pocketagents.ui.HomeScreen
import com.pocketagents.ui.AgentConfigScreen
import com.pocketagents.ui.CreateAgentScreen
import com.pocketagents.ui.NotesScreen
import com.pocketagents.ui.NotesViewModel
import com.pocketagents.ui.usage.UsageRoute
import com.pocketagents.ui.usage.UsageSegment
import com.pocketagents.ui.NodeScreen
import com.pocketagents.ui.SettingsScreen
import com.pocketagents.ui.SettingsViewModel
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemePrefsStore
import com.pocketagents.ui.theme.ThemePrefs
import com.pocketagents.ui.nav.NavDestination
import com.pocketagents.ui.nav.NavEvent
import com.pocketagents.ui.nav.NavState
import com.pocketagents.ui.nav.NavTab
import com.pocketagents.ui.formatWakeTime
import java.io.File
import kotlinx.coroutines.delay

class MainActivity : ComponentActivity() {

    private val requestNotifications = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* denial is non-fatal: in-app approvals still work */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        com.pocketagents.bridge.BridgeClient.authFile = java.io.File(filesDir, "bridge_auth.json")
        // The browser hands the OAuth redirect to a new instance on top of the sign-in tab.
        // Pass it to the instance already running and leave: one Activity, one app shell.
        if (com.pocketagents.ui.settings.capabilities.McpOAuthRelay.isRedirect(intent?.data) && !isTaskRoot) {
            startActivity(
                Intent(this, MainActivity::class.java)
                    .setAction(Intent.ACTION_VIEW)
                    .setData(intent.data)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            )
            finish()
            return
        }
        enableEdgeToEdge()
        // R4: the supervisor (another process) decides notifications from where the owner is.
        com.pocketagents.ui.nav.ForegroundUiState.publisher = { presence -> publishPresence(presence) }
        startSupervisor(bridgeOverrides(intent))
        // Cold start from a deep link (the app was closed while the sign-in page was open).
        if (savedInstanceState == null) handleDeepLink(intent)
        // On first run the notification prompt waits for the first answer (FirstRun), so the
        // welcome screen is not covered by a system dialog.
        if (com.pocketagents.ui.home.FirstRunPrefs(this).done) requestNotificationPermission()
        val lifecycleState = "ASLEEP"
        val savedNavState = savedInstanceState?.let { NavState.fromBundle(it.getBundle("navState")) }
        // A share that started the app. Not on a restore or a relaunch from Recents, which
        // carry the old intent again.
        if (savedInstanceState == null && (intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) handleShare(intent)
        setContent {
            val themePrefsStore = ThemePrefsStore(this)
            var themePrefs by remember { mutableStateOf(themePrefsStore.load()) }
            PaTheme(
                accentId = themePrefs.accentId,
                mode = themePrefs.mode,
            ) {
                AppShell(
                    onWake = { startSupervisor(bridgeOverrides(null)) },
                    initialLifecycleState = lifecycleState,
                    initialNavState = savedNavState,
                    themePrefs = themePrefs,
                    onUpdateThemePrefs = { updated ->
                        themePrefs = updated
                        themePrefsStore.save(updated)
                    },
                    onNavigateToSettingsMcpSetter = { cb -> navigateToSettingsMcp = cb },
                    onRequestNotifications = ::requestNotificationPermission,
                )
            }
        }
    }

    override fun onResume() {
        super.onResume()
        com.pocketagents.ui.nav.ForegroundUiState.onActivityResumed()
    }

    override fun onPause() {
        super.onPause()
        com.pocketagents.ui.nav.ForegroundUiState.onActivityPaused()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        startSupervisor(bridgeOverrides(intent))
        handleDeepLink(intent)
        handleShare(intent)
    }

    /** Text, a link or files shared from another app: the Share screen picks the agent. */
    private fun handleShare(intent: Intent?) {
        com.pocketagents.ui.attach.ShareInbox.fromIntent(this, intent, referrer)?.let(com.pocketagents.ui.attach.ShareInbox::offer)
    }

    /** Handles deep links: MCP OAuth redirect and Browser screen. */
    private fun handleDeepLink(intent: Intent?) {
        val action = intent?.action ?: return
        val data = intent?.data ?: return
        if (action != Intent.ACTION_VIEW) return
        val scheme = data.scheme ?: return
        val host = data.host ?: return
        if (scheme != "pocketagents") return

        when (host) {
            "mcp" -> {
                // The runtime checks the state and exchanges the code; this only carries it over.
                if (!com.pocketagents.ui.settings.capabilities.McpOAuthRelay.isRedirect(data)) return
                com.pocketagents.ui.settings.capabilities.McpOAuthRelay.deliver(applicationContext, data.toString())
                // Consumed: a rotation or restore must not deliver the same code again.
                intent?.data = null
                navigateToSettingsMcp?.invoke()
            }
            "browser" -> {
                // B8: the live view is BrowserActivity in :browser.
                val taskId = data.lastPathSegment ?: return
                startActivity(com.pocketagents.browser.BrowserActivity.intent(this, taskId))
            }
            // R4 notifications: "Agent replied" opens the chat, an approval opens Asks.
            "chat", "asks", "schedules", "task" -> {
                com.pocketagents.ui.nav.NotificationDeepLink.parse(data.toString())
                    ?.let(com.pocketagents.ui.nav.NotificationDeepLink::offer)
                // Consumed: a rotation or restore must not open it again.
                intent.data = null
            }
        }
    }

    /** Tell the supervisor where the owner is (R4 notifications). Best effort. */
    private fun publishPresence(presence: com.pocketagents.ui.nav.ForegroundUiState.Presence) {
        try {
            startService(
                Intent(this, SupervisorService::class.java)
                    .setAction(SupervisorService.ACTION_UI_PRESENCE)
                    .putExtra(SupervisorService.EXTRA_UI_RESUMED, presence.resumed)
                    .putExtra(SupervisorService.EXTRA_UI_DESTINATION, presence.destination)
                    .putExtra(SupervisorService.EXTRA_UI_AGENT, presence.agentId)
                    .putExtra(SupervisorService.EXTRA_UI_SESSION, presence.sessionId),
            )
        } catch (_: Exception) {
            // Not allowed from the background: the next resume publishes again.
        }
    }

    /** Task id from the deep link, to open the Browser screen. */
    var pendingBrowserTaskId: String? = null
    /** Callback set by AppShell to navigate to Settings › MCP on a valid OAuth redirect. */
    var navigateToSettingsMcp: (() -> Unit)? = null
        private set

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    /** Optional bridge token/port supplied by an on-device acceptance harness (debug builds only). */
    private data class BridgeOverrides(val token: String?, val port: Int?)

    private fun isDebuggable(): Boolean =
        (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    private fun bridgeOverrides(source: Intent?): BridgeOverrides {
        if (!isDebuggable()) return BridgeOverrides(null, null)
        return BridgeOverrides(
            token = source?.getStringExtra(SupervisorService.EXTRA_BRIDGE_TOKEN)?.takeIf { it.isNotBlank() },
            port = source?.getIntExtra(SupervisorService.EXTRA_BRIDGE_PORT, 0)?.takeIf { it > 0 },
        )
    }

    private fun startSupervisor(overrides: BridgeOverrides = BridgeOverrides(null, null)) {
        val intent = Intent(this, SupervisorService::class.java).apply {
            action = SupervisorService.ACTION_WAKE
            overrides.token?.let { putExtra(SupervisorService.EXTRA_BRIDGE_TOKEN, it) }
            overrides.port?.let { putExtra(SupervisorService.EXTRA_BRIDGE_PORT, it) }
        }
        startForegroundService(intent)
    }
}

@Composable
fun AppShell(
    onWake: () -> Unit,
    initialLifecycleState: String,
    initialNavState: NavState? = null,
    themePrefs: ThemePrefs = ThemePrefs(),
    onUpdateThemePrefs: (ThemePrefs) -> Unit = {},
    onNavigateToSettingsMcpSetter: ((() -> Unit)?) -> Unit = {},
    onRequestNotifications: () -> Unit = {},
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val snackbarHostState = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val savedRoots = androidx.compose.runtime.saveable.rememberSaveableStateHolder()
    var settingsReset by rememberSaveable { mutableIntStateOf(0) }
    var chatSettingsOpen by rememberSaveable { mutableStateOf(false) }
    var newChatAgent by rememberSaveable { mutableStateOf<String?>(null) }
    var newChatVersion by rememberSaveable { androidx.compose.runtime.mutableLongStateOf(0L) }
    var undoJob by remember { mutableStateOf<kotlinx.coroutines.Job?>(null) }
    var modalSheetContent by remember { mutableStateOf<(@Composable () -> Unit)?>(null) }
    val navState = rememberSaveable(stateSaver = NavState.Saver) { mutableStateOf(initialNavState ?: NavState()) }
    LaunchedEffect(navState.value.current) {
        com.pocketagents.ui.nav.ForegroundUiState.onDestinationChanged(navState.value.current)
    }

    // Deep link from the MCP OAuth redirect: navigate to Settings › MCP.
    var navigateToSettingsMcp by remember { mutableStateOf<(() -> Unit)?>(null) }
    val goToSettingsMcp: () -> Unit = {
        navState.value = navState.value.reduce(NavEvent.TabSelected(NavTab.Settings))
    }
    // A Settings subpage requested from outside the app shell (writing-assist sheet).
    LaunchedEffect(com.pocketagents.ui.nav.SettingsDeepLink.page) {
        if (com.pocketagents.ui.nav.SettingsDeepLink.page != null) navState.value = navState.value.reduce(NavEvent.TabSelected(NavTab.Settings))
    }
    DisposableEffect(onNavigateToSettingsMcpSetter) {
        navigateToSettingsMcp = goToSettingsMcp
        onNavigateToSettingsMcpSetter(goToSettingsMcp)
        onDispose { onNavigateToSettingsMcpSetter(null) }
    }

    // Deep link from browser takeover notification: open Browser screen for task.
    var pendingBrowserTaskId by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(pendingBrowserTaskId) {
        pendingBrowserTaskId?.let { taskId ->
            // Navigate to the Browser screen for this task
            // We need to push it from the current tab
            context.startActivity(com.pocketagents.browser.BrowserActivity.intent(context, taskId))
            // Clear after navigation
            pendingBrowserTaskId = null
        }
    }
    DisposableEffect(context) {
        // Sync with Activity's pendingBrowserTaskId on startup
        val activity = context as androidx.activity.ComponentActivity
        val mainActivity = activity as? MainActivity
        mainActivity?.pendingBrowserTaskId?.let { taskId ->
            pendingBrowserTaskId = taskId
            mainActivity.pendingBrowserTaskId = null
        }
        onDispose { }
    }

    val isPaused by PauseManager.pausedFlow.collectAsStateWithLifecycle()
    val chatViewModel = remember { ChatViewModel.create(context.applicationContext, onWake) }
    var chatState by remember { mutableStateOf(chatViewModel.uiState) }
    LaunchedEffect(chatState.sessionId) {
        com.pocketagents.ui.nav.ForegroundUiState.onSessionChanged(chatState.sessionId)
    }
    DisposableEffect(chatViewModel, lifecycleOwner) {
        chatViewModel.observeState { chatState = it }
        chatViewModel.connect(lifecycleOwner)
        onDispose { chatViewModel.disconnect() }
    }
    var pendingNewTask by remember { mutableStateOf(false) }
    // R4: a notification opened the app on a chat, an ask or the schedules.
    LaunchedEffect(com.pocketagents.ui.nav.NotificationDeepLink.version) {
        when (val target = com.pocketagents.ui.nav.NotificationDeepLink.take()) {
            is com.pocketagents.ui.nav.NotificationDeepLink.Target.Chat -> {
                chatSettingsOpen = false
                if (target.projectId.isNotBlank()) chatViewModel.openProjectSession(target.projectId, target.agentId, target.sessionId)
                navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Chat(agentId = target.agentId, from = NavTab.Agents)))
            }
            is com.pocketagents.ui.nav.NotificationDeepLink.Target.Asks ->
                navState.value = navState.value.reduce(NavEvent.TabSelected(NavTab.Asks))
            com.pocketagents.ui.nav.NotificationDeepLink.Target.Schedules ->
                navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Jobs(from = NavTab.Agents)))
            com.pocketagents.ui.nav.NotificationDeepLink.Target.NewTask -> {
                chatSettingsOpen = false
                navState.value = navState.value.reduce(NavEvent.TabSelected(NavTab.Agents))
                pendingNewTask = true
            }
            null -> Unit
        }
    }

    val hiddenDeclines = remember { mutableStateMapOf<String, Boolean>() }
    val declineController = remember(chatViewModel) {
        com.pocketagents.ui.asks.DeferredDeclineController(sendDecline = chatViewModel::onReject)
    }
    val decline: (String) -> Unit = { id ->
        chatState.pendingApprovals.firstOrNull { it.approvalId == id }?.let { request ->
            if (declineController.decline(request)) {
                hiddenDeclines[id] = true
                undoJob?.cancel()
                snackbarHostState.currentSnackbarData?.dismiss()
                undoJob = scope.launch {
                    val result = kotlinx.coroutines.withTimeoutOrNull(5000L) {
                        snackbarHostState.showSnackbar("Declined", "Undo", duration = SnackbarDuration.Indefinite)
                    }
                    if (result == SnackbarResult.ActionPerformed && declineController.hasPending(id)) {
                        declineController.undo(id)
                        hiddenDeclines.remove(id)
                    }
                }
            } else {
                scope.launch { snackbarHostState.showSnackbar("Declined; request was about to expire") }
            }
        }
    }
    LaunchedEffect(declineController) {
        while (true) { declineController.tick(); delay(100L) }
    }
    DisposableEffect(lifecycleOwner, declineController) {
        val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) {
                declineController.onStop()
                undoJob?.cancel()
                snackbarHostState.currentSnackbarData?.dismiss()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer); declineController.onStop() }
    }
    LaunchedEffect(chatState.pendingApprovals) {
        hiddenDeclines.keys.toList().filter { id -> chatState.pendingApprovals.none { it.approvalId == id } }.forEach {
            declineController.undo(it); hiddenDeclines.remove(it)
        }
    }
    LaunchedEffect(newChatAgent, chatState.createdSessionVersion, chatState.isCreatingSession, chatState.responseError) {
        val agentId = newChatAgent
        if (agentId != null && !chatState.isCreatingSession) {
            if (chatState.createdSessionVersion > newChatVersion) {
                newChatAgent = null
                navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Chat(agentId, navState.value.selectedTab)))
            } else if (chatState.responseError != null) {
                newChatAgent = null
                snackbarHostState.showSnackbar(chatState.responseError!!)
            }
        }
    }
    // Attachments (R1b): the files waiting in the chat composer. Activity-scoped so a copy
    // keeps running when the photo picker covers the app.
    val attachViewModel = remember { com.pocketagents.ui.attach.AttachmentsViewModel.create(context.applicationContext) }
    var attachState by remember { mutableStateOf(attachViewModel.uiState) }
    val activeProject = chatState.projects.firstOrNull { it.id == chatState.activeProjectId }
    val activeProjectName = activeProject?.name?.takeIf { it.isNotBlank() } ?: "this project"
    LaunchedEffect(chatState.activeProjectId, activeProject?.type) {
        attachViewModel.setProject(chatState.activeProjectId, activeProject?.type != com.pocketagents.ui.PROJECT_TYPE_NOTES_ONLY)
    }
    val pickPhotos = androidx.activity.compose.rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(com.pocketagents.ui.attach.AttachFormat.MAX_ATTACHMENTS),
    ) { uris -> attachViewModel.addUploads(uris.map { it.toString() }) }
    val pickFiles = androidx.activity.compose.rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris -> attachViewModel.addUploads(uris.map { it.toString() }) }
    // Shared from another app: show the Share screen over whatever is open.
    LaunchedEffect(com.pocketagents.ui.attach.ShareInbox.version) {
        if (com.pocketagents.ui.attach.ShareInbox.pending != null && navState.value.current !is NavDestination.Share) {
            chatSettingsOpen = false
            navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Share(from = navState.value.selectedTab)))
        }
    }

    // Projects (G2): activity-scoped so clone progress notifications continue off-screen.
    val projectsViewModel = remember { com.pocketagents.ui.projects.ProjectsViewModel.create(context.applicationContext) }
    var projectsState by remember { mutableStateOf(projectsViewModel.uiState) }
    DisposableEffect(projectsViewModel) {
        projectsViewModel.observeState { projectsState = it }
        projectsViewModel.connect()
        onDispose { projectsViewModel.disconnect() }
    }
    // Keep the chat model's catalogue (Home project line, Memory filter) in step.
    LaunchedEffect(projectsState.projects.map { it.id }) { chatViewModel.refreshProjects() }

    // Project detail (R1b) is activity-scoped too: a file copy keeps running while another screen
    // is open, and the chat sheet it owns (rename, archive, delete) is shared with the chat screen.
    val projectDetailViewModel = remember { com.pocketagents.ui.projects.detail.ProjectDetailViewModel.create(context.applicationContext) }
    var projectDetailState by remember { mutableStateOf(projectDetailViewModel.uiState) }
    DisposableEffect(projectDetailViewModel) {
        projectDetailViewModel.observeState { projectDetailState = it }
        projectDetailViewModel.connect()
        onDispose { projectDetailViewModel.disconnect() }
    }
    // Import and export (R1b): one copy at a time, and it keeps running across screens.
    val transferViewModel = remember {
        com.pocketagents.ui.projects.transfer.ProjectTransferViewModel.create(context.applicationContext)
    }
    var transferState by remember { mutableStateOf(transferViewModel.uiState) }
    DisposableEffect(transferViewModel) {
        transferViewModel.onProjectsChanged = { projectsViewModel.refresh() }
        transferViewModel.onFilesChanged = { id ->
            if (projectDetailViewModel.uiState.projectId == id) projectDetailViewModel.loadFiles()
            projectsViewModel.refreshGitState(id)
        }
        transferViewModel.observeState { transferState = it }
        transferViewModel.connect()
        onDispose { transferViewModel.disconnect() }
    }
    DisposableEffect(attachViewModel) {
        attachViewModel.onFilesChanged = { id ->
            if (projectDetailViewModel.uiState.projectId == id) projectDetailViewModel.loadFiles()
            projectsViewModel.refreshGitState(id)
        }
        attachViewModel.observeState { attachState = it }
        attachViewModel.connect()
        onDispose { attachViewModel.disconnect() }
    }
    LaunchedEffect(transferState.shareReady?.id) {
        val ready = transferState.shareReady ?: return@LaunchedEffect
        transferViewModel.consumeShare(ready.id)
        if (!com.pocketagents.ui.projects.detail.FileSharing.share(context, ready)) {
            snackbarHostState.showSnackbar("No app on this phone can receive ${ready.name}.")
        }
    }
    val settingsViewModel = remember { SettingsViewModel.create(context.applicationContext) }
    var settingsState by remember { mutableStateOf(settingsViewModel.uiState) }
    DisposableEffect(settingsViewModel, lifecycleOwner) {
        settingsViewModel.observeState { settingsState = it }
        settingsViewModel.connect(lifecycleOwner)
        onDispose { settingsViewModel.disconnect() }
    }
    LaunchedEffect(settingsState.providerSaveVersion) {
        if (settingsState.providerSaveVersion > 0) onWake()
    }
    var supervisorLifecycle by remember { mutableStateOf<String?>(null) }
    var nowMillis by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(lifecycleOwner) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                nowMillis = System.currentTimeMillis()
                supervisorLifecycle = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    runCatching { File(context.filesDir, SupervisorService.STATE_FILE).readText().trim().takeIf { it.isNotBlank() } }.getOrNull()
                }
                delay(1000)
            }
        }
    }
    val lifecycle = if (chatState.lifecycle == "ERROR") "ERROR" else supervisorLifecycle ?: chatState.lifecycle.ifBlank { initialLifecycleState }
    val snapshot = (chatState.healthSnapshot ?: HealthSnapshot()).copy(isPaused = isPaused, lifecycleState = lifecycle)
    val workingAgents = chatState.workingAgentIds.mapNotNull { id -> chatState.agents.firstOrNull { it.id == id }?.name }
    val visibleRequests = chatState.pendingApprovals.filterNot { hiddenDeclines.containsKey(it.approvalId) }
    val pendingCount = visibleRequests.size
    val pendingAgentIds = chatState.pendingApprovalAgentId?.let { setOf(it) } ?: emptySet()

    // App-wide connection banner. Single source of truth: the supervisor lifecycle says
    // whether the runtime should be up; the chat bridge says whether it is. Normal
    // sleep/wake never shows it (see ConnectionBannerTracker).
    val bannerTracker = remember { com.pocketagents.ui.components.ConnectionBannerTracker() }
    var bannerKind by remember { mutableStateOf(com.pocketagents.ui.components.ConnectionBannerKind.HIDDEN) }
    LaunchedEffect(supervisorLifecycle, chatState.bridgeConnected, chatState.connectFailures) {
        while (true) {
            bannerKind = bannerTracker.update(System.currentTimeMillis(), supervisorLifecycle, chatState.bridgeConnected, chatState.connectFailures)
            if (!bannerTracker.isTiming || bannerKind == com.pocketagents.ui.components.ConnectionBannerKind.UNREACHABLE) break
            delay(250)
        }
    }
    // The runtime just came up but chat is still in its reconnect back-off: connect now so a
    // normal wake never flashes the banner.
    LaunchedEffect(supervisorLifecycle) {
        if (com.pocketagents.ui.components.ConnectionBannerTracker.runtimeExpectedUp(supervisorLifecycle) && !chatState.bridgeConnected) {
            chatViewModel.reconnectNow()
        }
    }
    // Settings stops retrying after a few attempts; reattach it whenever the runtime is reachable again.
    LaunchedEffect(chatState.bridgeConnected) {
        if (chatState.bridgeConnected && settingsState.connectionStatus != "connected") {
            settingsViewModel.connect(null, userInitiated = true)
        }
    }
    val retryConnection: () -> Unit = {
        bannerTracker.restart(System.currentTimeMillis(), chatState.connectFailures)
        bannerKind = com.pocketagents.ui.components.ConnectionBannerKind.RECONNECTING
        onWake()
        chatViewModel.reconnectNow()
    }

    fun openChat(agentId: String) {
        chatViewModel.setSelectedAgent(agentId)
        navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Chat(agentId = agentId, from = navState.value.selectedTab)))
    }

    fun openNode() {
        navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Node(from = navState.value.selectedTab)))
    }

    /** Create a fresh session for [agentId]; the chat opens once the runtime confirms it. */
    fun startNewChat(agentId: String) {
        if (chatState.isCreatingSession) return
        chatViewModel.setSelectedAgent(agentId)
        newChatVersion = chatState.createdSessionVersion
        newChatAgent = agentId
        chatViewModel.createSession(agentId = agentId)
    }

    // R4 quick-task widget: once the agents are known, a new chat with the one used last.
    LaunchedEffect(pendingNewTask, chatState.agents, chatState.isCreatingSession) {
        if (!pendingNewTask || chatState.agents.isEmpty() || chatState.isCreatingSession) return@LaunchedEffect
        pendingNewTask = false
        val agent = chatState.agents.firstOrNull { it.id == chatState.selectedAgentId && it.enabled }
            ?: chatState.agents.firstOrNull { it.enabled }
        if (agent != null) startNewChat(agent.id)
    }

    /** Drop every pushed screen that belongs to a deleted agent, landing where the owner came from. */
    fun leaveDeletedAgent(agentId: String) {
        val stack = navState.value.backStack.filterNot {
            (it is NavDestination.Chat && it.agentId == agentId) || (it is NavDestination.AgentSettings && it.agentId == agentId)
        }.ifEmpty { listOf(NavDestination.Agents) }
        navState.value = NavState(stack, NavDestination.selectedTabOf(stack.last()))
    }

    // Bug: the view-model can move its selection off the open chat's agent (that agent was
    // deleted or vanished from a fresh agents list), which showed another agent's thread under
    // this agent's header. Keep the open chat on its own agent, or leave it when the agent is gone.
    val openChat = navState.value.current as? NavDestination.Chat
    LaunchedEffect(openChat?.agentId, chatState.agents, chatState.selectedAgentId) {
        val dest = openChat ?: return@LaunchedEffect
        when (chatAgentSync(dest.agentId, chatState.selectedAgentId, chatState.agents.map { it.id })) {
            ChatAgentSync.SELECT_NAV_AGENT -> chatViewModel.setSelectedAgent(dest.agentId)
            ChatAgentSync.LEAVE -> leaveDeletedAgent(dest.agentId)
            ChatAgentSync.NONE -> Unit
        }
    }

    fun openAgentSettings(agentId: String) {
        navState.value = navState.value.reduce(NavEvent.Push(NavDestination.AgentSettings(agentId = agentId, from = NavTab.Settings)))
    }

    fun openUsage(segment: UsageSegment = UsageSegment.WEEK, agentFilter: String? = null) {
        navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Usage(from = NavTab.Agents, segment = segment, agentFilter = agentFilter)))
    }

    fun openProjects() {
        navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Projects(from = NavTab.Agents)))
    }

    fun openJobs() {
        navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Jobs(from = NavTab.Agents)))
    }

    fun supervisorAction(action: String) { context.startService(Intent(context, SupervisorService::class.java).setAction(action)) }
    val onTogglePause: (Boolean) -> Unit = { paused ->
        if (paused != PauseManager.isPaused) PauseManager.toggle()
        supervisorAction(if (paused) SupervisorService.ACTION_PAUSE else SupervisorService.ACTION_RESUME)
    }

    // First run (R5): one welcome screen before Home on a phone that never sent a message.
    val firstRunPrefs = remember { com.pocketagents.ui.home.FirstRunPrefs(context) }
    var firstRunDone by remember { mutableStateOf(firstRunPrefs.done) }
    var askNotificationsAfterAnswer by remember { mutableStateOf(false) }
    // Waits for the chat list, so an owner who already chatted never sees it flash.
    val showFirstRun = chatState.sessionsLoaded &&
        com.pocketagents.ui.home.FirstRun.shouldShow(firstRunDone, chatViewModel.hasChattedBefore(), chatState.agents)
    LaunchedEffect(firstRunDone, chatState.sessions) {
        // An owner who already chatted (an update, or a restored backup) never sees it.
        if (!firstRunDone && chatViewModel.hasChattedBefore()) { firstRunPrefs.done = true; firstRunDone = true }
    }
    LaunchedEffect(askNotificationsAfterAnswer, chatState.messages.lastOrNull()?.id, chatState.isStreaming) {
        val answered = chatState.messages.any { it.sender == com.pocketagents.ui.Sender.AGENT } && !chatState.isStreaming
        if (askNotificationsAfterAnswer && answered) { askNotificationsAfterAnswer = false; onRequestNotifications() }
    }
    if (showFirstRun) {
        com.pocketagents.ui.home.FirstRunScreen(
            agents = chatState.agents,
            onStart = { agentId, question ->
                firstRunPrefs.done = true; firstRunDone = true
                askNotificationsAfterAnswer = true
                openChat(agentId)
                chatViewModel.setDraft(question)
            },
            onHaveKey = {
                firstRunPrefs.done = true; firstRunDone = true
                com.pocketagents.ui.nav.SettingsDeepLink.page = "models"
                navState.value = navState.value.reduce(NavEvent.TabSelected(NavTab.Settings))
            },
        )
        return
    }

    Scaffold(
        bottomBar = { if (NavDestination.isTab(navState.value.current)) BottomNavBar(navState.value, pendingCount, {
            // The Settings tab always opens Settings' root, also when coming from another tab
            // (its open subpage is otherwise restored from saved state).
            if (it == NavTab.Settings) settingsReset++
            navState.value = navState.value.reduce(NavEvent.TabSelected(it))
        }) },
        content = { innerPadding ->
            Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).padding(innerPadding).imePadding()) {
                com.pocketagents.ui.components.ConnectionBanner(
                    kind = bannerKind,
                    onRetry = retryConnection,
                    detailsText = "Your agents should be running on this phone, but the app couldn't reach them after " +
                        "${chatState.connectFailures} tries. Retry starts them again. Your conversations and queued messages are kept." +
                        " (Runtime state: ${supervisorLifecycle ?: "unknown"}.)",
                    onOpenNode = ::openNode,
                )
                Box(Modifier.fillMaxSize()) {
                    savedRoots.SaveableStateProvider(navState.value.current.javaClass.name) {
                    when (val current = navState.value.current) {
                        is NavDestination.Agents -> HomeScreen(
                            snapshot = snapshot,
                            pendingCount = pendingCount,
                            onWake = onWake,
                            onOpenChat = ::openChat,
                            onNewChat = ::startNewChat,
                            onAsks = { navState.value = navState.value.reduce(NavEvent.TabSelected(NavTab.Asks)) },
                            onOpenNode = ::openNode,
                            // Home's New chat sheet: "Create an agent".
                            onOpenAgent = { navState.value = navState.value.reduce(NavEvent.Push(NavDestination.CreateAgent(from = NavTab.Agents))) },
                            onTogglePause = onTogglePause,
                            agents = chatState.agents,
                            sessions = chatState.sessions,
                            activeProjectId = chatState.activeProjectId,
                            activeProjectName = chatState.projects.firstOrNull { it.id == chatState.activeProjectId }?.name,
                            onOpenProjects = ::openProjects,
                            starredAgentIds = chatState.starredAgentIds,
                            pendingAgentIds = pendingAgentIds,
                            onToggleStarredAgent = chatViewModel::toggleStarredAgent,
                            onOpenAgentSettings = ::openAgentSettings,
                            nextWakeAt = chatState.nextWakeAt,
                            spendUsd = chatState.spendUsd,
                            scheduleLabel = chatState.wakeTimes.firstOrNull()?.let { formatWakeTime(it) } ?: "",
                            nowMillis = nowMillis,
                            pendingRequests = visibleRequests,
                            onApproveAsk = chatViewModel::onApprove,
                            onDeclineAsk = decline,
                            lifecycleState = com.pocketagents.supervisor.LifecycleState.entries.firstOrNull { it.name == lifecycle }
                                ?: com.pocketagents.supervisor.LifecycleState.ASLEEP,
                            workingAgents = workingAgents,
                            recentRuns = chatState.recentRuns,
                            onOpenResult = { run ->
                                openChat(run.agentId)
                                run.sessionId?.let(chatViewModel::openApprovalThread)
                            },
                            onStarter = { starter ->
                                openChat(starter.agentId)
                                chatViewModel.setDraft(starter.draft)
                            },
                        )
                        is NavDestination.Asks -> com.pocketagents.ui.AsksScreen(
                            requests = visibleRequests,
                            onApprove = chatViewModel::onApprove,
                            onApproveWith = chatViewModel::onApproveWith,
                            onDecline = decline,
                            agentNames = chatState.agents.associate { it.id to it.name },
                            onReviewRequest = { request ->
                                val agentId = request.agentId
                                val sessionId = request.sessionId
                                if (agentId != null && sessionId != null) {
                                    openChat(agentId)
                                    chatViewModel.openApprovalThread(sessionId)
                                }
                            },
                            onOpenAgentSettings = { openAgentSettings(chatState.selectedAgentId) },
                        )
                        is NavDestination.Memory -> key(chatState.activeProjectId) {
                            val notesViewModel = remember {
                                NotesViewModel.create(context, onWake).also { it.setProject(chatState.activeProjectId) }
                            }
                            var notesState by remember { mutableStateOf(notesViewModel.uiState) }
                            DisposableEffect(notesViewModel, lifecycleOwner) {
                                notesViewModel.observeState { notesState = it }
                                notesViewModel.connect(lifecycleOwner)
                                onDispose { notesViewModel.disconnect() }
                            }
                            NotesScreen(
                                uiState = notesState.copy(activeProjectId = chatState.activeProjectId,
                                    activeProjectName = chatState.projects.firstOrNull { it.id == chatState.activeProjectId }?.name ?: "Current project"),
                                projects = chatState.projects,
                                onProjectSelected = chatViewModel::switchProject,
                                onQueryChange = notesViewModel::onQueryChange,
                                onTagSelected = notesViewModel::onTagSelected,
                                onScopeSelected = notesViewModel::onScopeSelected,
                                onSelectNote = notesViewModel::onSelectNote,
                                onClearSelection = notesViewModel::onClearSelection,
                                onEditNote = notesViewModel::onEditNote,
                                onDelete = notesViewModel::deleteNote,
                                onNewNote = notesViewModel::onNewNote,
                                onDismissEditor = notesViewModel::onDismissEditor,
                                onSave = notesViewModel::saveNote,
                                onReviewStale = { navState.value = navState.value.reduce(NavEvent.TabSelected(NavTab.Asks)) },
                            )
                        }
                        is NavDestination.Settings -> SettingsScreen(
                            uiState = settingsState,
                            showBackButton = false,
                            rootReset = settingsReset,
                            onSaveModelGroupOrder = settingsViewModel::saveModelGroupOrder,
                            onResetModelGroupOrder = settingsViewModel::resetModelGroupOrder,
                            onRefresh = settingsViewModel::refresh,
                            onBack = { navState.value = navState.value.reduce(NavEvent.PopToRoot) },
                            onTestAndSaveProvider = settingsViewModel::testAndSaveProvider,
                            onRemoveProviderKey = settingsViewModel::removeProviderKey,
                            onToggleTool = settingsViewModel::toggleTool,
                            onUpdateToolConfig = settingsViewModel::updateToolConfig,
                            onDismissError = settingsViewModel::clearError,
                            onWake = onWake,
                            onReconnect = { settingsViewModel.connect(lifecycleOwner, userInitiated = true) },
                            themePrefs = themePrefs,
                            onUpdateThemePrefs = onUpdateThemePrefs,
                            onOpenAgent = { agentId -> openAgentSettings(agentId) },
                            onClearBrowserSpace = settingsViewModel::clearBrowserSpace,
                            onClearAllBrowserData = settingsViewModel::clearAllBrowserData,
                            onSaveBrowserHttpHosts = settingsViewModel::saveBrowserHttpHosts,
                            onRetryBrowserCapabilities = {
                                // Offline: wake the runtime; Settings re-queries on its next `ready`.
                                if (settingsState.connectionStatus != "connected") onWake()
                                settingsViewModel.retryBrowserCapabilities()
                            },
                            onOpenUsage = { openUsage() },
                        )
                        is NavDestination.Node -> NodeScreen(
                            onBack = { navState.value = navState.value.reduce(NavEvent.Pop) },
                            snapshot = snapshot,
                            pendingCount = pendingCount,
                            onWake = onWake,
                            onOpenChat = ::openChat,
                            onAsks = { navState.value = navState.value.reduce(NavEvent.TabSelected(NavTab.Asks)) },
                            onTogglePause = onTogglePause,
                            lifecycleState = lifecycle,
                            isPaused = isPaused,
                            activeAgentId = chatState.selectedAgentId,
                            onStop = { supervisorAction(SupervisorService.ACTION_SLEEP) },
                            onSleep = { supervisorAction(SupervisorService.ACTION_SLEEP) },
                            onOpenAgent = { openAgentSettings(chatState.selectedAgentId) },
                            nextWakeAt = chatState.nextWakeAt,
                            spendUsd = chatState.spendUsd,
                            scheduleLabel = chatState.wakeTimes.firstOrNull()?.let { formatWakeTime(it) } ?: "",
                            nowMillis = nowMillis,
                            wakeTimes = chatState.wakeTimes,
                            onOpenUsage = ::openUsage,
                            onOpenJobs = ::openJobs,
                            workingAgents = workingAgents,
                            onStopAll = chatViewModel::stopAllTurns,
                            pendingAsks = visibleRequests.size,
                        )
                        is NavDestination.Chat -> if (chatSettingsOpen) SettingsScreen(
                            uiState = settingsState,
                            onBack = { chatSettingsOpen = false },
                            showBackButton = true,
                            initialPage = "models",
                            onTestAndSaveProvider = settingsViewModel::testAndSaveProvider,
                            onRemoveProviderKey = settingsViewModel::removeProviderKey,
                            onToggleTool = settingsViewModel::toggleTool,
                            onUpdateToolConfig = settingsViewModel::updateToolConfig,
                            onDismissError = settingsViewModel::clearError,
                            onWake = onWake,
                            onReconnect = settingsViewModel::refresh,
                        ) else ChatScreen(
                            uiState = chatState.copy(lifecycle = lifecycle),
                            isPaused = isPaused,
                            selectedAgent = current.agentId,
                            onDraftChange = chatViewModel::setDraft,
                            onOpenAgent = { agent -> openAgentSettings(agent.id) },
                            onOpenKeySettings = { chatSettingsOpen = true },
                            onRetry = chatViewModel::retryFailedTurn,
                            onStatusSlipConsumed = chatViewModel::consumeStatusSlip,
                            onSend = { text, agent ->
                                // The chips leave the composer only when the message was accepted.
                                if (chatViewModel.onSend(text, agent, attachState.ready)) attachViewModel.clearSent()
                            },
                            attachState = attachState,
                            attachProjectName = activeProjectName,
                            onPickPhotos = {
                                pickPhotos.launch(androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                            },
                            onPickFiles = { pickFiles.launch(arrayOf("*/*")) },
                            onLoadProjectFiles = attachViewModel::loadFiles,
                            onAttachProjectFile = attachViewModel::addProjectFile,
                            onRemoveAttachment = attachViewModel::remove,
                            onSetMessageModel = chatViewModel::setMessageModel,
                            onSetMessageSkill = chatViewModel::setMessageSkill,
                            onLoadSkillOptions = chatViewModel::loadSkillOptions,
                            onRetryLast = { chatViewModel.retryLastMessage() },
                            onAttachNoticeConsumed = attachViewModel::consumeNotice,
                            onApprove = chatViewModel::onApprove,
                            onApproveWith = chatViewModel::onApproveWith,
                            onReject = chatViewModel::onReject,
                            onBack = { navState.value = navState.value.reduce(NavEvent.Pop) },
                            onSessionSelected = chatViewModel::switchSession,
                            onSessionActions = { session ->
                                projectDetailViewModel.openChatActions(
                                    chatState.activeProjectId,
                                    com.pocketagents.ui.projects.detail.ProjectChat(session.id, session.agentId, session.title, null, session.lastMessageAt, false),
                                )
                            },
                            onCreateSession = { chatViewModel.createSession() },
                            onCompactChat = chatViewModel::compactChat,
                            changesLine = projectsState.gitStates[chatState.activeProjectId]?.takeIf { it.isRepo }?.let { git ->
                                com.pocketagents.ui.projects.BranchesFormat.chatMenuLine(git.sessions.firstOrNull { it.sessionId == chatState.sessionId })
                            },
                            changesEnabled = projectsState.gitStates[chatState.activeProjectId]?.sessions?.any { it.sessionId == chatState.sessionId } == true,
                            onOverflowOpened = { projectsViewModel.refreshGitState(chatState.activeProjectId) },
                            onOpenChanges = {
                                navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Changes(chatState.activeProjectId, chatState.sessionId, current.from)))
                            },
                            isStarred = current.agentId in chatState.starredAgentIds,
                            onToggleStarredAgent = { chatViewModel.toggleStarredAgent(current.agentId) },
                            onOpenBrowser = { card ->
                                context.startActivity(
                                    com.pocketagents.browser.BrowserActivity.intent(
                                        context,
                                        card.taskId,
                                        agentName = chatState.agents.firstOrNull { it.id == current.agentId }?.name,
                                        mode = com.pocketagents.browser.LiveTaskReducer.modeForCardStatus(card.status),
                                        reason = card.reason,
                                        takeOver = card.status == "needs_you",
                                        status = card.status,
                                    ),
                                )
                            },
                            onStopTurn = chatViewModel::stopTurn,
                            onContinueTurn = chatViewModel::continuePausedTurn,
                            onDismissPausedTurn = chatViewModel::dismissPausedTurn,
                        )
                        is NavDestination.Browser -> {
                            val browserViewModel = remember(current.taskId) {
                                BrowserViewModel.create(
                                    bridgeClient = chatViewModel.bridgeClientRef,
                                    taskId = current.taskId,
                                    onWake = onWake,
                                    context = context,
                                )
                            }
                            BrowserScreen(
                                viewModel = browserViewModel,
                                onBack = { navState.value = navState.value.reduce(NavEvent.Pop) },
                            )
                        }
                        // Keyed by agent: saved editor state (page, open sections) belongs to one agent.
                        is NavDestination.AgentSettings -> androidx.compose.runtime.key(current.agentId) {
                            Column(Modifier.fillMaxSize()) {
                                AgentConfigScreen(
                                    agentId = current.agentId,
                                    onBack = { navState.value = navState.value.reduce(NavEvent.Pop) },
                                    onSaved = { /* refresh handled by AgentViewModel reconnect */ },
                                    onDeleted = { leaveDeletedAgent(current.agentId) },
                                    onOpenUsage = { agentId -> openUsage(agentFilter = agentId) },
                                )
                            }
                        }
                        is NavDestination.CreateAgent -> CreateAgentScreen(
                            // Leaving the form (either way) discards its draft for the next visit.
                            onBack = {
                                savedRoots.removeState(current.javaClass.name)
                                navState.value = navState.value.reduce(NavEvent.Pop)
                            },
                            onCreated = { agentId ->
                                savedRoots.removeState(current.javaClass.name)
                                navState.value = navState.value.reduce(NavEvent.Pop)
                                startNewChat(agentId)
                            },
                        )
                        is NavDestination.Usage -> UsageRoute(
                            navState = navState.value,
                            onBack = { navState.value = navState.value.reduce(NavEvent.Pop) },
                            initialSegment = current.segment,
                            initialAgentFilter = current.agentFilter,
                            projectId = chatState.activeProjectId,
                            onOpenChat = { agentId, sessionId ->
                                openChat(agentId)
                                if (sessionId.isNotBlank()) chatViewModel.openUsageSession(agentId, sessionId)
                            },
                        )
                        is NavDestination.Jobs -> {
                            // R4 Schedules: lives while the screen is open.
                            val schedulesViewModel = remember { com.pocketagents.ui.schedules.SchedulesViewModel.create(context.applicationContext, onWake) }
                            DisposableEffect(schedulesViewModel) {
                                schedulesViewModel.connect()
                                onDispose { schedulesViewModel.disconnect() }
                            }
                            val schedulesState by schedulesViewModel.state.collectAsStateWithLifecycle()
                            com.pocketagents.ui.schedules.SchedulesRoute(
                                state = schedulesState,
                                agents = chatState.agents,
                                onBack = { navState.value = navState.value.reduce(NavEvent.Pop) },
                                onSave = schedulesViewModel::save,
                                onSetEnabled = schedulesViewModel::setEnabled,
                                onRunNow = schedulesViewModel::runNow,
                                onDelete = schedulesViewModel::delete,
                                onLoadRuns = schedulesViewModel::loadRuns,
                                onOpenChat = { projectId, agentId, sessionId ->
                                    chatViewModel.openProjectSession(projectId, agentId, sessionId)
                                    navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Chat(agentId = agentId, from = current.from)))
                                },
                                defaultAgentId = chatState.selectedAgentId,
                            )
                        }
                        is NavDestination.Projects -> com.pocketagents.ui.projects.ProjectsRoute(
                            viewModel = projectsViewModel,
                            state = projectsState,
                            activeProjectId = chatState.activeProjectId,
                            onBack = { navState.value = navState.value.reduce(NavEvent.Pop) },
                            onSwitchProject = chatViewModel::switchProject,
                            onOpenProject = { id -> navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Project(id, current.from))) },
                            transfer = transferViewModel,
                            transferState = transferState,
                        )
                        is NavDestination.Project -> com.pocketagents.ui.projects.detail.ProjectDetailRoute(
                            viewModel = projectDetailViewModel,
                            state = projectDetailState,
                            projectId = current.projectId,
                            project = projectsState.projects.firstOrNull { it.id == current.projectId }
                                ?: chatState.projects.firstOrNull { it.id == current.projectId },
                            gitState = projectsState.gitStates[current.projectId],
                            agents = chatState.agents,
                            transfer = transferViewModel,
                            transferState = transferState,
                            onBack = { navState.value = navState.value.reduce(NavEvent.Pop) },
                            onOpenChat = { chat ->
                                // Not openChat(): that would record the agent against the project being left.
                                chatViewModel.openProjectSession(current.projectId, chat.agentId, chat.id)
                                navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Chat(agentId = chat.agentId, from = current.from)))
                            },
                            projects = projectsViewModel,
                            projectsState = projectsState,
                            onOpenChanges = { work ->
                                navState.value = navState.value.reduce(NavEvent.Push(NavDestination.Changes(current.projectId, work.sessionId, current.from)))
                            },
                        )
                        is NavDestination.Changes -> {
                            val work = projectsState.gitStates[current.projectId]?.sessions?.firstOrNull { it.sessionId == current.sessionId }
                            val title = (projectDetailState.takeIf { it.projectId == current.projectId }
                                ?.let { it.chats.orEmpty() + it.archivedChats.orEmpty() }?.firstOrNull { it.id == current.sessionId }?.title
                                ?: chatState.sessions.firstOrNull { it.id == current.sessionId }?.title)?.takeIf { it.isNotBlank() }
                            com.pocketagents.ui.projects.ChangesRoute(
                                viewModel = projectsViewModel,
                                state = projectsState,
                                projectId = current.projectId,
                                sessionId = current.sessionId,
                                chatTitle = title,
                                agentName = work?.let { w -> chatState.agents.firstOrNull { it.id == w.agentId }?.name },
                                onBack = { navState.value = navState.value.reduce(NavEvent.Pop) },
                                onAskCommit = {
                                    val agentId = work?.agentId ?: return@ChangesRoute
                                    // Back to the chat that owns the branch, with the request ready to send.
                                    val stack = navState.value.backStack.dropLast(1)
                                    val chatBelow = stack.lastOrNull() as? NavDestination.Chat
                                    chatViewModel.openProjectSession(current.projectId, agentId, current.sessionId)
                                    chatViewModel.setDraft(com.pocketagents.ui.projects.BranchesFormat.ASK_TO_COMMIT)
                                    navState.value = if (chatBelow != null && chatBelow.agentId == agentId) {
                                        navState.value.reduce(NavEvent.Pop)
                                    } else {
                                        navState.value.reduce(NavEvent.Replace(NavDestination.Chat(agentId = agentId, from = current.from)))
                                    }
                                },
                            )
                        }
                        is NavDestination.Share -> {
                            val shared = com.pocketagents.ui.attach.ShareInbox.pending
                            if (shared == null) {
                                // Restored without its content (the app was closed in between).
                                LaunchedEffect(Unit) { navState.value = navState.value.reduce(NavEvent.Pop) }
                            } else {
                                com.pocketagents.ui.attach.ShareScreen(
                                    payload = shared,
                                    agents = chatState.agents.filter { it.enabled },
                                    projectName = activeProjectName,
                                    onPick = { agent ->
                                        com.pocketagents.ui.attach.ShareInbox.clear()
                                        chatViewModel.setSelectedAgent(agent.id)
                                        if (shared.text.isNotBlank()) chatViewModel.setDraft(shared.text)
                                        navState.value = navState.value.reduce(NavEvent.Replace(NavDestination.Chat(agentId = agent.id, from = current.from)))
                                        if (shared.uris.isNotEmpty()) attachViewModel.addUploads(shared.uris)
                                    },
                                    onCancel = {
                                        com.pocketagents.ui.attach.ShareInbox.clear()
                                        navState.value = navState.value.reduce(NavEvent.Pop)
                                    },
                                )
                            }
                        }
                        else -> Text("Unknown destination")
                    }
                    }
                }
            }
        },
        snackbarHost = { SnackbarHost(snackbarHostState) },
    )

    // Owner confirmation for a paired computer (pairing, provider-key changes), on any screen.
    com.pocketagents.ui.remote.RemoteAccessConfirmationHost()

    // Rename, archive or delete a chat, from the project screen or the chat's own list.
    com.pocketagents.ui.projects.detail.ChatActionsHost(projectDetailViewModel, projectDetailState, chatState.agents)

    BackHandler(enabled = !chatSettingsOpen && NavDestination.isPushed(navState.value.current)) {
        if (navState.value.current is NavDestination.Share) com.pocketagents.ui.attach.ShareInbox.clear()
        navState.value = navState.value.reduce(NavEvent.Pop)
    }
}

@Composable
fun BottomNavBar(navState: NavState, pendingCount: Int, onTabSelected: (NavTab) -> Unit) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val navWidth = maxOf(maxWidth, (64 * LocalDensity.current.fontScale).dp * 4)
        Box(Modifier.horizontalScroll(rememberScrollState())) {
            Box(Modifier.width(navWidth)) {
                ShortNavigationBar(
                    modifier = Modifier.background(MaterialTheme.colorScheme.surfaceContainerLowest),
                ) {
                    val tabs = listOf(NavTab.Agents, NavTab.Asks, NavTab.Memory, NavTab.Settings)
                    tabs.forEach { tab ->
                        val isSelected = navState.current == NavDestination.toDestination(tab)
                        val badgeCount = if (tab == NavTab.Asks) pendingCount else 0
                        val description = if (badgeCount > 0) pluralStringResource(R.plurals.pa_nav_pending_asks, badgeCount, badgeCount) else tabLabel(tab)
                        // Material Symbols Rounded, filled for the selected tab (prototype .nav).
                        val icon = navIconRes(tab, isSelected)
                        ShortNavigationBarItem(
                            icon = {
                                Box {
                                    Icon(painter = painterResource(icon), contentDescription = null)
                                    if (badgeCount > 0) {
                                        androidx.compose.foundation.layout.Box(
                                            modifier = androidx.compose.ui.Modifier
                                                .align(androidx.compose.ui.Alignment.TopEnd)
                                                .offset(x = 8.dp, y = (-6).dp),
                                        ) {
                                            androidx.compose.material3.Surface(
                                                color = MaterialTheme.colorScheme.tertiaryContainer,
                                                shape = androidx.compose.foundation.shape.CircleShape,
                                            ) {
                                                androidx.compose.material3.Text(
                                                    text = if (badgeCount > 99) "99+" else badgeCount.toString(),
                                                    style = androidx.compose.ui.text.TextStyle(
                                                        fontSize = PaType.labelSmall.fontSize,
                                                        fontWeight = androidx.compose.ui.text.font.FontWeight.Bold,
                                                        color = MaterialTheme.colorScheme.onTertiaryContainer,
                                                    ),
                                                    modifier = androidx.compose.ui.Modifier.padding(horizontal = 4.dp, vertical = 1.dp),
                                                )
                                            }
                                        }
                                    }
                                }
                            },
                            label = { Text(text = tabLabel(tab), style = MaterialTheme.typography.labelLarge, maxLines = 1) },
                            modifier = Modifier.semantics {
                                contentDescription = description
                            },
                            selected = isSelected,
                            onClick = { onTabSelected(tab) },
                        )
                    }
                }
            }
        }
    }
}

internal fun navIconRes(tab: NavTab, selected: Boolean): Int = when (tab) {
    NavTab.Agents -> if (selected) R.drawable.ms_smart_toy_fill else R.drawable.ms_smart_toy
    NavTab.Asks -> if (selected) R.drawable.ms_front_hand_fill else R.drawable.ms_front_hand
    NavTab.Memory -> if (selected) R.drawable.ms_neurology_fill else R.drawable.ms_neurology
    NavTab.Settings -> if (selected) R.drawable.ms_settings_fill else R.drawable.ms_settings
}

private fun tabLabel(tab: NavTab): String = when (tab) {
    NavTab.Agents -> "Agents"
    NavTab.Asks -> "Asks"
    NavTab.Memory -> "Memory"
    NavTab.Settings -> "Settings"
}