package com.pocketagents.ui

import com.pocketagents.approvals.ApprovalRequest
import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertEquals
import org.junit.Test

class ConversationPresentationTest {
    private fun request(kind: String = "tool_call", payload: JSONObject = JSONObject(), tool: String = "files.delete") =
        ApprovalRequest("ask", "task", "run", kind, tool, "Review action", payload, 0, "ask_first", false)

    @Test
    fun `destructive decisions require authoritative risk metadata rather than tool name guesses`() {
        assertFalse(isDestructiveApproval(request()))
        assertTrue(isDestructiveApproval(request(kind = "destructive")))
        assertTrue(isDestructiveApproval(request(payload = JSONObject().put("riskTier", "destructive"))))
        assertTrue(isDestructiveApproval(request(payload = JSONObject().put("risk_tier", "DESTRUCTIVE"))))
        assertTrue(isDestructiveApproval(request(payload = JSONObject().put("risk", "destructive"))))
        assertFalse(isDestructiveApproval(request(payload = JSONObject().put("riskTier", "write"))))
    }

    @Test
    fun `avatar config survives reopening across conversation identities with safe fallback`() {
        val agent = AgentItem("agent-reviewer", "Reviewer", "", "",
            JSONObject().put("model", "custom-model").put("avatarStyle", "identicon").put("avatarSeed", "custom-seed").toString(),
            "ask_first", true)
        assertEquals("custom-seed", avatarFor(agent).seed)
        assertEquals("identicon", avatarFor(agent).style)
        assertEquals(avatarFor(agent.id), avatarFor(agent.copy(configJson = "malformed")))
        assertEquals(avatarFor(agent.id).style,
            avatarFor(agent.copy(configJson = JSONObject().put("avatarStyle", "invalid/style").toString())).style)
    }
}
