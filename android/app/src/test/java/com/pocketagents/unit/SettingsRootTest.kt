package com.pocketagents.unit

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.pocketagents.ui.*
import com.pocketagents.ui.theme.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** R5: Settings root has no tabs; Models and Connections & abilities replace four separate entries. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xxhdpi")
class SettingsRootTest {
    @get:Rule val compose = createComposeRule()

    private fun show() = compose.setContent { PaTheme {
        SettingsScreen(SettingsUiState(), {}, onTestAndSaveProvider = { _, _, _ -> },
            onToggleTool = { _, _ -> }, onUpdateToolConfig = { _, _, _ -> }, onDismissError = {},
            onWake = {}, onReconnect = {})
    } }

    @Test fun rootListsMergedEntriesAndNoTabs() {
        show()
        listOf("Models", "Connections & abilities", "Agents", "Usage & limits", "Advanced", "Backup & restore", "Diagnostics")
            .forEach { compose.onNodeWithText(it).performScrollTo().assertExists() }
        listOf("General", "MCP", "Providers", "Model groups", "Connected to the node").forEach {
            compose.onAllNodesWithText(it).assertCountEquals(0)
        }
    }

    @Test fun modelsPageHoldsOrderAndProviders() {
        show()
        compose.onNodeWithText("Models").performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.OnClick)
        compose.onNodeWithText("Fast").assertExists()
        compose.onNodeWithText("Pro").assertExists()
        compose.onNodeWithText("Providers").assertExists()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText("Connections & abilities").assertExists()
    }
}
