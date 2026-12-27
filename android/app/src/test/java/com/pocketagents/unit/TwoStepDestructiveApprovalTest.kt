package com.pocketagents.unit

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.AsksScreen
import com.pocketagents.ui.theme.PaTheme
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
class TwoStepDestructiveApprovalTest {

    @get:Rule
    val composeTestRule = createComposeRule()

    private fun createDestructiveRequest(id: String = "del-1") = ApprovalRequest(
        approvalId = id,
        taskId = "task-1",
        runId = "run-1",
        kind = "del",
        toolName = "delete_table",
        summary = "Delete legacy contacts sqlite table",
        payload = JSONObject(),
        expiresAt = 0L,
        policy = "prompt",
        notify = true,
    )

    @Test
    fun `one tap on destructive approve does not send approval and enters armed state`() {
        var approvedId: String? = null
        val req = createDestructiveRequest()

        composeTestRule.setContent {
            PaTheme {
                AsksScreen(
                    requests = listOf(req),
                    onApprove = { approvedId = it },
                    onDecline = {},
                )
            }
        }

        // Tap Approve
        composeTestRule.onNodeWithText("Approve").performClick()

        // Approval must NOT be sent yet
        assertEquals(null, approvedId)

        // Armed warning and "Confirm delete" button appear
        composeTestRule.onNodeWithText("Confirm delete").assertIsDisplayed()
        composeTestRule.onNodeWithText("Tap Confirm delete to go ahead.").assertIsDisplayed()

        // Tap Confirm delete
        composeTestRule.onNodeWithText("Confirm delete").performClick()
        assertEquals("del-1", approvedId)
    }
}
