package com.pocketagents.supervisor

import com.pocketagents.ui.nav.ForegroundUiState
import com.pocketagents.ui.nav.NavDestination
import com.pocketagents.ui.nav.NavTab
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ApprovalNotificationDecisionTest {

    @Test
    fun `suppresses notification when app is in foreground and viewing that agent chat and same session`() {
        val agentId = "agent-reviewer"
        val sessionId = "session-123"
        val chatDest = NavDestination.Chat(agentId = agentId, from = NavTab.Agents)

        val shouldNotify = ForegroundUiState.shouldNotifyApproval(
            agentId = agentId,
            sessionId = sessionId,
            isForeground = true,
            isScreenInteractive = true,
            destination = chatDest,
            currentSession = sessionId
        )
        assertFalse("Should not notify when viewing requesting agent's chat session", shouldNotify)
    }

    @Test
    fun `notifies when viewing the same agent chat but a different session`() {
        val agentId = "agent-reviewer"
        val chatDest = NavDestination.Chat(agentId = agentId, from = NavTab.Agents)

        val shouldNotify = ForegroundUiState.shouldNotifyApproval(
            agentId = agentId,
            sessionId = "session-background-task",
            isForeground = true,
            isScreenInteractive = true,
            destination = chatDest,
            currentSession = "session-active-thread"
        )
        assertTrue("Should notify when viewing a different session of the same agent", shouldNotify)
    }

    @Test
    fun `suppresses notification when app is in foreground and viewing Asks tab`() {
        val shouldNotify = ForegroundUiState.shouldNotifyApproval(
            agentId = "agent-reviewer",
            isForeground = true,
            isScreenInteractive = true,
            destination = NavDestination.Asks
        )
        assertFalse("Should not notify when viewing Asks tab", shouldNotify)
    }

    @Test
    fun `notifies when viewing another agent chat in foreground`() {
        val chatDest = NavDestination.Chat(agentId = "other-agent", from = NavTab.Agents)
        val shouldNotify = ForegroundUiState.shouldNotifyApproval(
            agentId = "agent-reviewer",
            isForeground = true,
            isScreenInteractive = true,
            destination = chatDest
        )
        assertTrue("Should notify when viewing a different agent", shouldNotify)
    }

    @Test
    fun `notifies when app is backgrounded or screen is off`() {
        val chatDest = NavDestination.Chat(agentId = "agent-reviewer", from = NavTab.Agents)

        // Backgrounded
        assertTrue(
            "Should notify when app is not in foreground",
            ForegroundUiState.shouldNotifyApproval(
                agentId = "agent-reviewer",
                isForeground = false,
                isScreenInteractive = true,
                destination = chatDest
            )
        )

        // Screen off / not interactive
        assertTrue(
            "Should notify when screen is not interactive",
            ForegroundUiState.shouldNotifyApproval(
                agentId = "agent-reviewer",
                isForeground = true,
                isScreenInteractive = false,
                destination = chatDest
            )
        )
    }
}
