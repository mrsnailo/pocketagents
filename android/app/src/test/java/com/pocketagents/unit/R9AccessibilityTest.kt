package com.pocketagents.unit

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.runtime.SideEffect
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.pocketagents.ui.*
import com.pocketagents.ui.theme.*
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class R9AccessibilityTest {
    @get:Rule val compose = createComposeRule()

    @Test fun nodeBackIsAnOperableNamedControl() {
        var backs = 0
        compose.setContent {
            PaTheme {
                NodeScreen(HealthSnapshot(), 0, {}, {}, {}, {}, lifecycleState = "ASLEEP",
                    isPaused = false, reducedMotion = true, onBack = { backs++ })
            }
        }
        compose.onNodeWithContentDescription("Back").assertHasClickAction()
            .assertTouchHeightIsEqualTo(48.dp).performClick()
        assertEquals(1, backs)
        compose.onNodeWithContentDescription("Status: Ready").assertExists()
    }

    @Test fun skillsShowRuntimeCatalogWithNamedSwitches() {
        compose.setContent { PaTheme { SettingsSkillsTabContent(state = com.pocketagents.ui.settings.capabilities.CapabilitiesUiState(
            connection = "connected", skillsLoaded = true,
            skills = listOf(com.pocketagents.ui.settings.capabilities.SkillRowUi(
                id = "s1", name = "Owner skill", description = "Saved description", source = "anthropics/skills",
                enabled = true, version = 2, agentCount = 1)))) } }
        compose.onNodeWithText("Owner skill").assertIsDisplayed()
        compose.onNodeWithText("Saved description").assertIsDisplayed()
        compose.onNodeWithText("GitHub · v2 · 1 agent").assertIsDisplayed()
        compose.onNodeWithContentDescription("Lead Generator").assertDoesNotExist()
        compose.onAllNodes(isToggleable()).assertCountEquals(1)
        compose.onNodeWithContentDescription("Owner skill on").assertIsDisplayed()
    }

    @Test fun skillsEmptyStateOffersAddSkill() {
        compose.setContent { PaTheme { SettingsSkillsTabContent() } }
        compose.onNodeWithText("No skills yet").assertIsDisplayed()
        compose.onNodeWithText("Add skill").assertHasClickAction()
    }

    @Test fun mcpShowsConfiguredServersWithStatusWords() {
        compose.setContent { PaTheme { SettingsMcpTabContent(state = com.pocketagents.ui.settings.capabilities.CapabilitiesUiState(
            connection = "connected", serversLoaded = true,
            servers = listOf(com.pocketagents.ui.settings.capabilities.McpServerRowUi(
                id = "m1", name = "Owner server", kind = "remote", transport = "streamable_http",
                url = "https://mcp.example.com/mcp", enabled = false, auth = "none", hasToken = false)))) } }
        compose.onNodeWithText("Owner server").assertIsDisplayed()
        compose.onNodeWithText("mcp.example.com").assertIsDisplayed()
        compose.onNodeWithText("Off · HTTP").assertIsDisplayed()
        compose.onNodeWithContentDescription("Remote CRM Gateway").assertDoesNotExist()
        compose.onAllNodes(isToggleable()).assertCountEquals(1)
    }

    @Test fun mcpEmptyStateOffersAddServer() {
        compose.setContent { PaTheme { SettingsMcpTabContent() } }
        compose.onNodeWithText("No MCP servers yet").assertIsDisplayed()
        compose.onNodeWithText("Add server").assertHasClickAction()
    }

    @Test fun accentSwatchesHaveNamesRadioRoleAndSelectedState() {
        val prefs = androidx.compose.runtime.mutableStateOf(ThemePrefs())
        compose.setContent { PaTheme {
            SettingsScreen(SettingsUiState(), {}, onTestAndSaveProvider = { _, _, _ -> },
                onToggleTool = { _, _ -> }, onUpdateToolConfig = { _, _, _ -> }, onDismissError = {},
                onWake = {}, onReconnect = {}, themePrefs = prefs.value, onUpdateThemePrefs = { prefs.value = it })
        } }
        compose.onNodeWithContentDescription("Ocean").performScrollTo()
            .assert(androidx.compose.ui.test.SemanticsMatcher.expectValue(
                androidx.compose.ui.semantics.SemanticsProperties.Role, androidx.compose.ui.semantics.Role.RadioButton))
            .assertIsNotSelected().performClick().assertIsSelected()
        compose.onNodeWithContentDescription("Spruce").assertIsNotSelected()
    }

    @Test fun noteDeletionRequiresConfirmationAndSupportsCancel() {
        var deletes = 0
        val note = NoteItem("owned", "Owner note", "Keep this until confirmed")
        compose.setContent { PaTheme {
            NotesScreen(uiState = NotesUiState(notes = listOf(note), openNote = note), onDelete = { deletes++ })
        } }
        compose.onNodeWithText("Delete").performScrollTo().performClick()
        assertEquals(0, deletes)
        compose.onNodeWithText("Cancel").performScrollTo().performClick()
        assertEquals(0, deletes)
        compose.onNodeWithText("Delete").performScrollTo().performClick()
        compose.onNodeWithText("Confirm delete").performScrollTo().performClick()
        assertEquals(1, deletes)
    }

    @Test fun narrowLargeTextAgentChoicesAndSaveRemainReachable() {
        val agent = AgentItem("a", "Coffee researcher", "", "Keep outreach concise", "{}", "ask_first", true)
        compose.setContent {
            PaTheme {
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, 2f)) {
                    Box(Modifier.width(320.dp)) {
                        AgentConfigEditor("a", agent, emptySet(), {}, {}, { _ -> }, { _, _, _, _, _, _ -> }, { _, _, _ -> })
                    }
                }
            }
        }
        compose.onNodeWithText("Edit").performClick()
        compose.onNodeWithText("Name").performScrollTo().performTextReplacement("Updated researcher")
        compose.onNodeWithText("Save").assertIsDisplayed().assertHasClickAction()
        compose.onNodeWithText("Pro").performScrollTo().assertIsDisplayed().performClick()
        compose.onNodeWithText("Accept").performScrollTo().assertIsDisplayed().performClick()
        compose.onNodeWithText("Plan").performScrollTo().assertIsDisplayed().performClick()
    }
    @Test fun narrowLargeTextNavigationCanScrollToEveryNamedTab() {
        compose.setContent {
            PaTheme {
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, 2f)) {
                    Box(Modifier.width(320.dp)) {
                        com.pocketagents.BottomNavBar(com.pocketagents.ui.nav.NavState(), 12, {})
                    }
                }
            }
        }
        listOf("Agents", "Asks, 12 pending asks", "Memory", "Settings").forEach { label ->
            compose.onNodeWithContentDescription(label).performScrollTo().assertIsDisplayed().assertHasClickAction()
        }
    }

    @Test fun allPalettesUseMatchingPageAndSurfaceColors() {
        val observed = mutableMapOf<String, ColorScheme>()
        compose.setContent {
            Column {
                PaAccentSchemes.keys.forEach { accent ->
                    listOf(ThemeMode.LIGHT, ThemeMode.DARK).forEach { mode ->
                        PaTheme(accentId = accent, mode = mode) {
                            val colors = MaterialTheme.colorScheme
                            SideEffect { observed["$accent-$mode"] = colors }
                        }
                    }
                }
            }
        }
        compose.runOnIdle {
            assertEquals(12, observed.size)
            observed.forEach { (name, colors) ->
                assertEquals("$name page fill", colors.surface, colors.background)
                assertEquals("$name page text", colors.onSurface, colors.onBackground)
            }
        }
    }

}
