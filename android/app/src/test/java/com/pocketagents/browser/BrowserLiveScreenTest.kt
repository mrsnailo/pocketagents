package com.pocketagents.browser

import android.view.View
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class BrowserLiveScreenTest {
    @get:Rule
    val composeRule = createComposeRule()

    private var takeOvers = 0
    private var backs = 0

    private fun show(state: LiveTaskState, hasPage: Boolean?, mode: ThemeMode = ThemeMode.LIGHT) {
        val page = View(ApplicationProvider.getApplicationContext())
        composeRule.setContent {
            PaTheme(accentId = "spruce", mode = mode) {
                BrowserLiveScreen(
                    state = state,
                    hasPage = hasPage,
                    bridgeConnected = true,
                    pageView = page,
                    onBack = { backs++ },
                    onTakeOver = { takeOvers++; true },
                    onHandBack = { true },
                    onStop = { true },
                )
            }
        }
    }

    private val live = LiveTaskState(
        "t", url = "https://www.example.com/login", title = "Sign in", agentName = "Research Scout",
        lastStep = "Clicked “Sign in”", loadProgress = 40, tabCount = 2,
    )

    @Test
    fun `agent mode shows address, step, view-only hint and take over`() {
        show(live, hasPage = true)
        composeRule.onNodeWithText("example.com").assertExists()
        composeRule.onNodeWithText("Sign in").assertExists()
        composeRule.onNodeWithText("Research Scout is browsing").assertExists()
        composeRule.onNodeWithText("Clicked “Sign in”").assertExists()
        composeRule.onNodeWithText("View only · take over to use the page").assertExists()
        composeRule.onNodeWithContentDescription("Page loading").assertExists()
        composeRule.onNodeWithContentDescription("2 pages open").assertExists()
        composeRule.onNodeWithText("Take over").assertHeightIsAtLeast(48.dp).performClick()
        assertEquals(1, takeOvers)
    }

    @Test
    fun `owner mode offers hand back and no view-only hint`() {
        show(live.copy(mode = "HUMAN"), hasPage = true, mode = ThemeMode.DARK)
        composeRule.onNodeWithText("You're in control").assertExists()
        composeRule.onNodeWithText("Hand back").assertExists()
        composeRule.onAllNodesWithText("View only · take over to use the page").assertCountEquals(0)
    }

    @Test
    fun `tapping the address reveals the full url`() {
        show(live, hasPage = true)
        composeRule.onNodeWithContentDescription("Address example.com, secure connection").performClick()
        composeRule.onNodeWithText("https://www.example.com/login").assertExists()
        composeRule.onNodeWithContentDescription("Copy address").assertExists()
    }

    @Test
    fun `pending task says waiting for approval, not closed`() {
        show(LiveTaskState("t", agentName = "Research Scout", pending = true), hasPage = false)
        composeRule.onNodeWithText("Waiting for approval").assertExists()
        composeRule.onAllNodesWithText("This page is no longer open").assertCountEquals(0)
        composeRule.onAllNodesWithText("Take over").assertCountEquals(0)
        composeRule.onNodeWithText("Back to chat").performClick()
        assertEquals(1, backs)
    }

    @Test
    fun `closed task explains why and hides the controls`() {
        show(live.copy(mode = "CLOSED", closeReason = "task_expiry"), hasPage = true)
        composeRule.onNodeWithText("Browsing time ran out").assertExists()
        composeRule.onAllNodesWithText("Take over").assertCountEquals(0)
        composeRule.onAllNodesWithText("Stop").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Page loading").assertCountEquals(0)
    }

    @Test
    fun `binding shows starting browser`() {
        show(LiveTaskState("t"), hasPage = null)
        composeRule.onNodeWithText("Starting browser…").assertExists()
    }
}
