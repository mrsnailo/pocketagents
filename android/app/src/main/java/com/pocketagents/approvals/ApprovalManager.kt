package com.pocketagents.approvals

import com.pocketagents.bridge.BridgeClient
import org.json.JSONObject
import java.util.UUID

data class ApprovalRequest(
    val approvalId: String,
    val taskId: String,
    val runId: String,
    val kind: String,
    val toolName: String? = null,
    val summary: String,
    val payload: JSONObject,
    val expiresAt: Long,
    val policy: String,
    val notify: Boolean,
    val agentId: String? = null,
    val sessionId: String? = null,
    /** Owner-facing agent name (`approval.request.agentName`, design §6.4). */
    val agentName: String? = null,
    /** Owner-facing prompt line from the runtime (e.g. the browsing goal). */
    val prompt: String? = null,
)

class ApprovalManager(private val bridgeClient: BridgeClient? = null) {
    private val pending = mutableMapOf<String, ApprovalRequest>()

    fun handleApprovalRequest(req: ApprovalRequest) {
        pending[req.approvalId] = req
    }

    fun decide(approvalId: String, decision: String, editedPayload: JSONObject? = null, note: String? = null) {
        val eventId = UUID.randomUUID().toString()
        val payload = JSONObject().apply {
            put("approvalId", approvalId)
            put("decision", decision)
            put("eventId", eventId)
            if (editedPayload != null) put("editedPayload", editedPayload)
            if (note != null) put("note", note)
        }
        bridgeClient?.send("approval.decide", payload)
        pending.remove(approvalId)
    }

    fun expire(approvalId: String) {
        val eventId = UUID.randomUUID().toString()
        val payload = JSONObject().apply {
            put("approvalId", approvalId)
            put("eventId", eventId)
        }
        bridgeClient?.send("approval.expire", payload)
        pending.remove(approvalId)
    }

    fun handleExpired(approvalId: String) {
        pending.remove(approvalId)
    }

    fun pendingApproval(id: String): ApprovalRequest? = pending[id]
}
