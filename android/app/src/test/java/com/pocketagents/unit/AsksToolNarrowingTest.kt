package com.pocketagents.unit

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.AsksScreen
import com.pocketagents.ui.theme.PaTheme
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** The Asks tab narrows a tool request like the chat card: untick a tool, approve the rest. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
class AsksToolNarrowingTest {
    @get:Rule
    val composeTestRule = createComposeRule()

    @Test
    fun `unticking a tool in Asks approves only the ticked ones`() {
        var approved: Pair<String, List<String>>? = null
        val req = ApprovalRequest(
            approvalId = "tools-1", taskId = "t", runId = "r", kind = "setup_tools", toolName = "agent_request_tools",
            summary = "", expiresAt = 0L, policy = "prompt", notify = true,
            payload = JSONObject().put("requested", JSONArray()
                .put(JSONObject().put("id", "web-search").put("label", "Web search"))
                .put(JSONObject().put("id", "browser").put("label", "Browser"))),
        )
        composeTestRule.setContent {
            PaTheme {
                AsksScreen(requests = listOf(req), onApprove = {}, onDecline = {}, onApproveWith = { id, sel -> approved = id to sel })
            }
        }
        composeTestRule.onNodeWithText("Give 2 tools").performScrollTo()
        composeTestRule.onNodeWithText("Browser").performScrollTo().performClick()
        composeTestRule.onNodeWithText("Give 1 tool").performScrollTo().performClick()
        assertEquals("tools-1" to listOf("web-search"), approved)
    }
}
