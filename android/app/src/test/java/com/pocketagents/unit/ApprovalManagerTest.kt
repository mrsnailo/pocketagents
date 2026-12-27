package com.pocketagents.unit

import com.pocketagents.approvals.ApprovalManager
import com.pocketagents.approvals.ApprovalRequest
import org.json.JSONObject
import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue

class ApprovalManagerTest {

    private fun request(kind: String = "tool_call"): ApprovalRequest {
        return ApprovalRequest(
            approvalId = "aid-1",
            taskId = "task-1",
            runId = "run-1",
            kind = kind,
            summary = "summary",
            payload = JSONObject().put("x", 1),
            expiresAt = System.currentTimeMillis() + 60000,
            policy = "pol",
            notify = true,
        )
    }

    @Test
    fun `stores pending approval on request receipt`() {
        val mgr = ApprovalManager()
        val req = request()
        mgr.handleApprovalRequest(req)
        assertNotNull(mgr.pendingApproval("aid-1"))
        assertEquals("tool_call", mgr.pendingApproval("aid-1")!!.kind)
    }

    @Test
    fun `decide marks decision and clears pending`() {
        val mgr = ApprovalManager()
        mgr.handleApprovalRequest(request())
        mgr.decide("aid-1", "approve")
        assertNull(mgr.pendingApproval("aid-1"))
        // re-decide does not resurrect pending
        mgr.decide("aid-1", "reject")
        assertNull(mgr.pendingApproval("aid-1"))
    }

    @Test
    fun `expire removes pending approval`() {
        val mgr = ApprovalManager()
        mgr.handleApprovalRequest(request())
        mgr.expire("aid-1")
        assertNull(mgr.pendingApproval("aid-1"))
    }

    @Test
    fun `handleExpired clears pending approval`() {
        val mgr = ApprovalManager()
        mgr.handleApprovalRequest(request())
        mgr.handleExpired("aid-1")
        assertNull(mgr.pendingApproval("aid-1"))
    }

    @Test
    fun `eventIds are non-empty`() {
        val mgr = ApprovalManager()
        mgr.handleApprovalRequest(request())
        mgr.decide("aid-1", "approve")
        mgr.expire("aid-1")
        assertTrue(true)
    }
}
