package com.pocketagents.unit

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.BottomNavBar
import com.pocketagents.ui.nav.*
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.supervisor.LifecycleState
import com.pocketagents.ui.*
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import com.pocketagents.ui.theme.ThemePrefs
import org.json.JSONObject
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.robolectric.RuntimeEnvironment
import android.provider.Settings
import androidx.test.core.app.ApplicationProvider
import org.junit.runner.RunWith
import org.robolectric.ParameterizedRobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Deterministic fixtures only. No ViewModel, bridge, provider or network is started. */
@RunWith(ParameterizedRobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class R9MatrixScreenshotTest(
    private val accent: String,
    private val mode: ThemeMode,
    private val fontScale: Float,
    private val screen: String,
) {
    companion object {
        private val screens = listOf(
            "home-empty", "home-populated", "home-asks", "home-long-name",
            "node-asleep", "node-waking", "node-active", "node-idle", "node-sleeping",
            "asks-empty", "asks-external", "asks-write", "asks-delete", "asks-multiple",
            "chat-empty", "chat-thread", "chat-typing", "chat-ask", "chat-markdown", "chat-error", "chat-streaming", "chat-long-word-rtl",
            "memory-empty", "memory-populated", "memory-pinned", "memory-search-results", "memory-no-match", "memory-editor", "memory-detail",
            "settings-general", "settings-providers", "settings-provider-key", "settings-provider-no-key",
            "settings-groups", "settings-group-fast", "settings-group-pro", "settings-tools", "settings-tool-web_search", "settings-tool-memory_search", "settings-tool-device_health", "settings-tool-shell_exec", "settings-tool-cli_agent", "settings-diagnostics",
            "settings-skills", "settings-mcp", "settings-agents", "agent-settings",
            "jobs-empty", "jobs-populated", "jobs-editor",
            "nav-agents", "nav-asks", "nav-memory", "nav-settings",
        )

        @JvmStatic
        @ParameterizedRobolectricTestRunner.Parameters(name = "{3}-{0}-{1}-font{2}")
        fun variants(): List<Array<Any>> = listOf("spruce", "ocean", "rose", "wallpaper-fallback").flatMap { accent ->
            listOf(ThemeMode.DARK, ThemeMode.LIGHT).flatMap { mode ->
                listOf(1f, 2f).flatMap { font -> screens.map { screen -> arrayOf<Any>(accent, mode, font, screen) } }
            }
        }
    }

    private val agent = AgentItem("lead-gen", "Lead Gen", "Finds independent shops", "Draft friendly emails", "{}", "ask_first", true)
    private val health = HealthSnapshot(supervisorRssBytes = 18 * 1024 * 1024L, runtimeRssBytes = 42 * 1024 * 1024L)
    private val candidates = listOf("opencode", "kilo", "gemini", "nvidia", "groq", "openrouter")
        .map { ModelGroupCandidateState(it, "catalog-model") }
    private val tools = listOf(
        ToolSettingsState("web_search", true, Availability.AVAILABLE, ToolConfig.WebSearch(SearchProvider.AUTO), 1, SaveState.IDLE, null),
        ToolSettingsState("memory_search", true, Availability.AVAILABLE, ToolConfig.MemorySearch(MemorySearchMode.LOCAL, 20), 1, SaveState.IDLE, null),
        ToolSettingsState("device_health", true, Availability.AVAILABLE, ToolConfig.DeviceHealth(300, emptyList()), 1, SaveState.IDLE, null),
        ToolSettingsState("shell_exec", false, Availability.UNSUPPORTED, ToolConfig.ShellExec(ShellBackend.NONE, "", false), 1, SaveState.IDLE, "Needs paired server"),
        ToolSettingsState("cli_agent", false, Availability.UNSUPPORTED, ToolConfig.CliAgent("", 30), 1, SaveState.IDLE, "Needs paired server"),
    )
    private val settings = SettingsUiState(
        modelGroups = listOf(ModelGroupSettingsState("@fast", "Fast", candidates), ModelGroupSettingsState("@reasoning", "Pro", candidates)),
        tools = tools,
    )
    private val note = NoteItem("brief", "Independent coffee shops", "Owner-operated stores in Berlin.", updatedAt = 0L)
    private val user = ChatMessage(id = "u1", sender = Sender.USER, text = "Find independent coffee shops.", timestamp = "10:14", createdAt = 0L)
    private val reply = ChatMessage(id = "a1", sender = Sender.AGENT, text = "Found **24 candidates**. Review the draft before sending.", timestamp = "10:15", createdAt = 0L, agent = agent.name)

    private fun ask(kind: String) = ApprovalRequest(
        approvalId = "ask-$kind", taskId = "task", runId = "run", kind = kind,
        toolName = if (kind == "del") "delete_table" else "send_email",
        summary = if (kind == "del") "Delete old contacts" else "Send the outreach draft",
        payload = JSONObject(), expiresAt = 0L, policy = "prompt", notify = true,
    )

    @get:Rule val compose = createComposeRule()
    private var previousMotionScale = 1f
    @After fun restoreFontScale() {
        RuntimeEnvironment.setFontScale(1f)
        Settings.Global.putFloat(ApplicationProvider.getApplicationContext<android.content.Context>().contentResolver,
            Settings.Global.ANIMATOR_DURATION_SCALE, previousMotionScale)
    }
    @Before fun configureFontScale() {
        RuntimeEnvironment.setFontScale(fontScale)
        val resolver = ApplicationProvider.getApplicationContext<android.content.Context>().contentResolver
        previousMotionScale = Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
        Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    }

    @Test
    fun screenMatrix() {
        compose.mainClock.autoAdvance = false
        // Each state gets its own composition and Robolectric lifecycle. Reusing
        // one root across 57 scenes allowed CI to capture the previous scene.
        compose.setContent {
            PaTheme(accentId = accent, mode = mode) {
                Surface(Modifier.fillMaxSize()) { Screen(screen) }
            }
        }
        compose.mainClock.advanceTimeBy(32)
        val name = screen
            // Markdown is prepared on Default. Idle on Main alone does not mean
            // parsing finished; a blank response must never become its golden.
            val expected = when (name) {
                "chat-markdown" -> "Results"
                "chat-long-word-rtl" -> "مرحبا بك"
                "chat-thread", "chat-typing", "chat-ask", "chat-error", "chat-streaming" -> "Found 24 candidates"
                else -> null
            }
            if (expected != null) compose.waitUntil(10_000) {
                compose.mainClock.advanceTimeByFrame()
                compose.onAllNodes(hasText(expected, substring = true)).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onAllNodes(isRoot()).onLast().captureRoboImage(
                "src/test/screenshots/r9/$name-$accent-${mode.name.lowercase()}-font$fontScale.png",
                roborazziOptions = RoborazziOptions(compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0f)),
            )
    }

    @Composable
    internal fun Screen(screen: String = this.screen) {
        when {
            screen.startsWith("home-") -> HomeScreen(
                snapshot = health, pendingCount = if (screen == "home-asks") 1 else 0,
                onWake = {}, onOpenChat = {}, onAsks = {}, onOpenNode = {}, onOpenAgent = {}, onTogglePause = {},
                agents = when (screen) {
                    "home-empty" -> emptyList()
                    "home-long-name" -> listOf(agent.copy(name = "Autonomous lead generation for independent regional coffee shops"))
                    else -> listOf(agent)
                },
                sessions = listOf(SessionItem("s1", agent.id, "Outreach", 0L, 0L, "Draft ready for review")),
                pendingRequests = if (screen == "home-asks") listOf(ask("ext")) else emptyList(),
                lifecycleState = LifecycleState.ASLEEP, nowMillis = 0L, reducedMotion = true,
            )
            screen.startsWith("node-") -> NodeScreen(
                snapshot = health, pendingCount = 0, onWake = {}, onOpenChat = {}, onAsks = {}, onTogglePause = {},
                lifecycleState = screen.removePrefix("node-").uppercase(), isPaused = false, nowMillis = 0L, reducedMotion = true,
            )
            screen.startsWith("asks-") -> AsksScreen(
                requests = when (screen) {
                    "asks-empty" -> emptyList()
                    "asks-multiple" -> listOf(ask("ext"), ask("write"), ask("del"))
                    "asks-write" -> listOf(ask("write"))
                    "asks-delete" -> listOf(ask("del"))
                    else -> listOf(ask("ext"))
                }, onApprove = {}, onDecline = {},
            )
            screen.startsWith("chat-") -> ChatScreen(
                uiState = ChatUiState(
                    agents = listOf(agent), selectedAgentId = agent.id,
                    messages = when (screen) {
                        "chat-empty" -> emptyList()
                        "chat-long-word-rtl" -> listOf(user.copy(text = "Rindfleischetikettierungsüberwachungsaufgabenübertragungsgesetz"), reply.copy(text = "مرحبا بك! هذا نص باللغة العربية لاختبار اتجاه النص."))
                        "chat-markdown" -> listOf(reply.copy(text = "# Results\n\n- **24 shops**\n- [Review](https://example.com)\n\n```sql\nSELECT name FROM shops;\n```\n\n| Area | Count |\n|---|---|\n| Mitte | 8 |"))
                        else -> listOf(user, reply)
                    },
                    isAwaitingResponse = screen == "chat-typing",
                    isStreaming = screen == "chat-streaming",
                    responseError = if (screen == "chat-error") "Provider unavailable. Try again." else null,
                    pendingApproval = if (screen == "chat-ask") ask("ext") else null,
                    pendingApprovalAgentId = if (screen == "chat-ask") agent.id else null,
                ), selectedAgent = agent.id, reducedMotion = true,
            )
            screen.startsWith("memory-") -> NotesScreen(
                uiState = NotesUiState(
                    notes = if (screen == "memory-empty") emptyList() else listOf(note),
                    query = when (screen) { "memory-no-match" -> "unmatched"; "memory-search-results" -> "coffee"; else -> "" },
                    isEditorOpen = screen == "memory-editor", editorTitle = "Customer brief", editorBody = "Independent shops only",
                    openNote = note.takeIf { screen == "memory-detail" },
                ), memoryPrefs = MemoryPrefs.createForTest(null).also { if (screen == "memory-pinned") it.setPinned(note.id, true) },
            )
            screen == "settings-general" -> SettingsScreen(
                uiState = SettingsUiState(), onBack = {}, onTestAndSaveProvider = { _, _, _ -> },
                onToggleTool = { _, _ -> }, onUpdateToolConfig = { _, _, _ -> }, onDismissError = {}, onWake = {}, onReconnect = {},
                themePrefs = ThemePrefs(accent, mode),
            )
            screen == "settings-providers" -> SettingsProvidersPreview(SettingsUiState())
            screen.startsWith("settings-provider-") -> SettingsProviderDetailPreview("gemini",
                ProviderSettingsState("gemini", "Gemini", screen == "settings-provider-key", null, null, null))
            screen == "settings-groups" -> SettingsGroupsPreview(settings)
            screen.startsWith("settings-group-") -> SettingsGroupDetailPage(
                if (screen.endsWith("pro")) "@reasoning" else "@fast", settings.modelGroups.first(), false, setOf("gemini"), {}, {},
            )
            screen.startsWith("settings-tool-") -> {
                val id = screen.removePrefix("settings-tool-")
                SettingsToolDetailPage(id, tools.first { it.id == id }, { _, _ -> }, { _, _, _ -> }, {})
            }
            screen == "settings-tools" -> SettingsToolsPreview(settings)
            screen == "settings-diagnostics" -> SettingsDiagnosticsPreview(SettingsUiState())
            screen == "settings-skills" -> SettingsSkillsTabContent()
            screen == "settings-mcp" -> SettingsMcpTabContent()
            screen == "settings-agents" -> SettingsAgentsList(listOf(agent), onOpenAgent = {})
            screen == "agent-settings" -> AgentConfigEditor(
                agentId = agent.id, agent = agent, attachedSkillIds = emptySet(), onBack = {}, onSaved = {},
                onUpdateAgent = { _, _, _, _, _, _ -> }, onToggleSkill = { _, _, _ -> },
            )
            screen.startsWith("jobs-") -> com.pocketagents.ui.schedules.SchedulesRoute(
                state = com.pocketagents.ui.schedules.SchedulesState(
                    schedules = if (screen == "jobs-populated") listOf(com.pocketagents.ui.schedules.Schedule(
                        "daily", "project", agent.id, "Daily briefing", "Brief me.", "30 7 * * *", null, 0L, true, true, "wake_and_ask", null, null, null, null, null,
                    )) else emptyList(),
                ),
                agents = listOf(agent), onBack = {}, onSave = {}, onSetEnabled = { _, _ -> }, onRunNow = {},
                onDelete = {}, onLoadRuns = {}, onOpenChat = { _, _, _ -> }, defaultAgentId = agent.id,
                initialEditor = if (screen == "jobs-editor") com.pocketagents.ui.schedules.ScheduleDraft(
                    agentId = agent.id, title = "", prompt = "", timing = com.pocketagents.ui.schedules.Timing(com.pocketagents.ui.schedules.Repeat.DAILY, 9, 0),
                ) else null,
            )
            screen.startsWith("nav-") -> {
                val tab = when (screen) { "nav-asks" -> NavTab.Asks; "nav-memory" -> NavTab.Memory; "nav-settings" -> NavTab.Settings; else -> NavTab.Agents }
                BottomNavBar(NavState(backStack = listOf(NavDestination.toDestination(tab)), selectedTab = tab), 12, {})
            }
        }
    }
}
