package com.pocketagents.unit

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.RoborazziRule
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.ui.*
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import com.pocketagents.ui.theme.ThemePrefs
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w360dp-h800dp-xhdpi")
class SettingsScreenshotTest {

    @get:Rule
    val roborazziRule = RoborazziRule(
        options = RoborazziRule.Options(
            outputDirectoryPath = "src/test/screenshots",
        )
    )

    private fun sampleUiState(): SettingsUiState {
        val providers = listOf(
            ProviderSettingsState("opencode", "OpenCode", false, null, null, null),
            ProviderSettingsState("kilo", "Kilo", false, null, null, null),
            ProviderSettingsState("gemini", "Gemini", true, null, null, null),
            ProviderSettingsState("nvidia", "NVIDIA", false, null, null, null),
            ProviderSettingsState("groq", "Groq", true, null, null, null),
            ProviderSettingsState("openrouter", "OpenRouter", false, null, null, null),
        )
        val candidates = listOf(
            ModelGroupCandidateState("opencode", "nemotron-3.5-lightning-free"),
            ModelGroupCandidateState("kilo", "kilo-auto/free"),
            ModelGroupCandidateState("gemini", "gemini-flash-latest"),
            ModelGroupCandidateState("nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b"),
            ModelGroupCandidateState("groq", "llama-3.3-70b-versatile"),
            ModelGroupCandidateState("openrouter", "openrouter/free"),
        )
        val groups = listOf(
            ModelGroupSettingsState("@fast", "Fast", candidates),
            ModelGroupSettingsState("@reasoning", "Pro", candidates),
        )
        val tools = listOf(
            ToolSettingsState("web_search", true, Availability.AVAILABLE, ToolConfig.WebSearch(SearchProvider.AUTO), 1, SaveState.IDLE, null),
            ToolSettingsState("memory_search", true, Availability.AVAILABLE, ToolConfig.MemorySearch(MemorySearchMode.LOCAL, 20), 1, SaveState.IDLE, null),
            ToolSettingsState("device_health", true, Availability.AVAILABLE, ToolConfig.DeviceHealth(300, emptyList()), 1, SaveState.IDLE, null),
            ToolSettingsState("shell_exec", false, Availability.UNSUPPORTED, ToolConfig.ShellExec(ShellBackend.NONE, "", false), 1, SaveState.IDLE, "Needs paired server"),
            ToolSettingsState("cli_agent", false, Availability.UNSUPPORTED, ToolConfig.CliAgent("", 30), 1, SaveState.IDLE, "Needs paired server"),
        )
        val health = HealthSnapshot(
            runtimeRssBytes = 28 * 1024 * 1024L,
            dbSizeBytes = 200 * 1024L,
            uptimeSec = 76.0,
            lifecycleState = "ACTIVE",
        )
        return SettingsUiState(
            providers = providers,
            modelGroups = groups,
            tools = tools,
            connectionStatus = "connected",
            healthSnapshot = health,
        )
    }

    private fun capture(filename: String, accent: String, mode: ThemeMode) {
        val state = sampleUiState()
        captureRoboImage(
            filePath = "src/test/screenshots/$filename.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = accent, mode = mode) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsScreen(
                        uiState = state,
                        onBack = {},
                        onTestAndSaveProvider = { _, _, _ -> },
                        onToggleTool = { _, _ -> },
                        onUpdateToolConfig = { _, _, _ -> },
                        onDismissError = {},
                        onWake = {},
                        onReconnect = {},
                        themePrefs = ThemePrefs(accent, mode),
                    )
                }
            }
        }
    }

    @Test
    fun settingsGeneralSpruceDark() {
        capture("pa-r7-settings-general-spruce-dark", "spruce", ThemeMode.DARK)
    }

    @Test
    fun settingsGeneralSpruceLight() {
        capture("pa-r7-settings-general-spruce-light", "spruce", ThemeMode.LIGHT)
    }

    @Test
    fun settingsGeneralOceanDark() {
        capture("pa-r7-settings-general-ocean-dark", "ocean", ThemeMode.DARK)
    }

    @Test
    fun settingsGeneralRoseDark() {
        capture("pa-r7-settings-general-rose-dark", "rose", ThemeMode.DARK)
    }

    @Test
    fun settingsProvidersPageDark() {
        val state = sampleUiState()
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r7-settings-providers-dark.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = "spruce", mode = ThemeMode.DARK) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsProvidersPreview(state)
                }
            }
        }
    }

    @Test
    fun settingsProviderDetailWithKeyDark() {
        val providerState = ProviderSettingsState("gemini", "Gemini", true, null, null, null)
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r7-settings-provider-with-key-dark.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = "spruce", mode = ThemeMode.DARK) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsProviderDetailPreview("gemini", providerState)
                }
            }
        }
    }

    @Test
    fun settingsProviderDetailWithoutKeyDark() {
        val providerState = ProviderSettingsState("nvidia", "NVIDIA", false, null, null, null)
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r7-settings-provider-without-key-dark.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = "spruce", mode = ThemeMode.DARK) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsProviderDetailPreview("nvidia", providerState)
                }
            }
        }
    }

    @Test
    fun settingsGroupsPageDark() {
        val state = sampleUiState()
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r7-settings-groups-dark.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = "spruce", mode = ThemeMode.DARK) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsGroupsPreview(state)
                }
            }
        }
    }

    @Test
    fun settingsToolsPageDark() {
        val state = sampleUiState()
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r7-settings-tools-dark.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = "spruce", mode = ThemeMode.DARK) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsToolsPreview(state)
                }
            }
        }
    }

    @Test
    fun settingsDiagnosticsPageDark() {
        val state = sampleUiState()
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r7-settings-diagnostics-dark.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = "spruce", mode = ThemeMode.DARK) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsDiagnosticsPreview(state)
                }
            }
        }
    }

    @Test
    fun settingsSkillsTabDark() {
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r8b-settings-skills-dark.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = "spruce", mode = ThemeMode.DARK) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsSkillsTabContent()
                }
            }
        }
    }

    @Test
    fun settingsMcpTabDark() {
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r8b-settings-mcp-dark.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = "spruce", mode = ThemeMode.DARK) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsMcpTabContent()
                }
            }
        }
    }

    @Test
    fun settingsAgentsTabDark() {
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r8b-settings-agents-dark.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(accentId = "spruce", mode = ThemeMode.DARK) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    SettingsAgentsTabContent(onOpenAgent = {})
                }
            }
        }
    }
}
