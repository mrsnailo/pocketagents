package com.pocketagents.unit

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.*
import com.pocketagents.ui.theme.*
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.After
import org.junit.Before
import org.robolectric.RuntimeEnvironment
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.ParameterizedRobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(ParameterizedRobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class R9InteractionScreenshotTest(private val accent: String, private val mode: ThemeMode, private val font: Float) {
    companion object {
        @JvmStatic @ParameterizedRobolectricTestRunner.Parameters(name = "{0}-{1}-font{2}")
        fun variants(): List<Array<Any>> = listOf("spruce", "ocean", "rose", "wallpaper-fallback").flatMap { accent ->
            listOf(ThemeMode.DARK, ThemeMode.LIGHT).flatMap { mode -> listOf(1f, 2f).map { arrayOf<Any>(accent, mode, it) } }
        }
    }
    @After fun restoreFontScale() { RuntimeEnvironment.setFontScale(1f) }
    @Before fun configureFontScale() { RuntimeEnvironment.setFontScale(font) }
    @get:Rule val compose = createComposeRule()
    private fun capture(name: String) {
        compose.onAllNodes(isRoot()).onLast().captureRoboImage(
            "src/test/screenshots/r9/$name-$accent-${mode.name.lowercase()}-font$font.png",
            roborazziOptions = RoborazziOptions(compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0f)),
        )
    }

    @Test fun interactiveStates() {
        var scene by mutableStateOf("asks")
        var approved = 0
        var deleted = 0
        val agent = AgentItem("lead", "Lead Gen", "", "Research independent shops", "{}", "ask_first", true)
        compose.setContent {
            PaTheme(accentId = accent, mode = mode) {
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, font)) {
                    Surface(Modifier.fillMaxSize()) {
                        key(scene) {
                            when (scene) {
                                "asks" -> AsksScreen(listOf(ApprovalRequest("delete", "task", "run", "del", "delete_table", "Delete old contacts", JSONObject(), 0L, "prompt", true)), { approved++ }, {})
                                "job" -> com.pocketagents.ui.schedules.SchedulesRoute(
                                    state = com.pocketagents.ui.schedules.SchedulesState(schedules = listOf(com.pocketagents.ui.schedules.Schedule(
                                        "daily", "p", agent.id, "Daily briefing", "Brief me.", "30 7 * * *", null, 0L, true, true, "wake_and_ask", null, null, null, null, null,
                                    ))),
                                    agents = listOf(agent), onBack = {}, onSave = {}, onSetEnabled = { _, _ -> }, onRunNow = {},
                                    onDelete = { deleted++ }, onLoadRuns = {}, onOpenChat = { _, _, _ -> }, defaultAgentId = agent.id,
                                )
                                "agent" -> AgentConfigEditor(agent.id, agent, emptySet(), {}, {}, { _ -> }, { _, _, _, _, _, _ -> }, { _, _, _ -> })
                                "chat" -> ChatScreen(uiState = ChatUiState(agents = listOf(agent), selectedAgentId = agent.id), selectedAgent = agent.id, reducedMotion = true)
                            }
                        }
                    }
                }
            }
        }
        compose.onNodeWithText("Approve").performClick()
        compose.onNodeWithText("Confirm delete").assertIsDisplayed()
        assertEquals(0, approved)
        capture("asks-armed")

        compose.runOnIdle { scene = "job" }
        compose.onNodeWithText("Daily briefing").performClick()
        compose.onNodeWithContentDescription("Edit job").performClick()
        compose.onNodeWithText("Delete job").performScrollTo().performClick()
        compose.onNodeWithText("Delete this job?").assertIsDisplayed()
        assertEquals(0, deleted)
        capture("jobs-delete-dialog")

        compose.runOnIdle { scene = "agent" }
        compose.onNodeWithText("Edit").performClick()
        compose.onNodeWithText("Name").performScrollTo().performTextReplacement("Edited researcher")
        compose.onNodeWithText("Save").assertIsDisplayed()
        capture("agent-unsaved")

        compose.runOnIdle { scene = "chat" }
        compose.onNodeWithContentDescription("Conversation menu").performClick()
        capture("chat-overflow")
    }
}
