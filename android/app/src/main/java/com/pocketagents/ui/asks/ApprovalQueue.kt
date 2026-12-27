package com.pocketagents.ui.asks

import com.pocketagents.approvals.ApprovalRequest

/**
 * Pure Kotlin ApprovalQueue that maintains pending approval requests.
 *
 * Rules per spec §R4:
 * 1. Merges `approval.request` push events with `approvals.list` snapshot frames.
 * 2. De-duplicates by `approvalId`.
 * 3. Removes entries on `approval.decided` or `approval.expired`.
 * 4. Orders requests by the R3 rule:
 *    - EXT with expiry first (earliest expiry first)
 *    - EXT without expiry
 *    - other with expiry (earliest expiry first)
 *    - other without expiry (oldest / lowest approvalId first)
 * 5. Reconnect snapshot replaces previous pending approvals cleanly.
 */
class ApprovalQueue {

    private val entries = mutableMapOf<String, ApprovalRequest>()

    /**
     * Replace queue with a full snapshot from `approvals.list`.
     */
    fun onSnapshot(list: List<ApprovalRequest>) {
        entries.clear()
        for (req in list) {
            entries[req.approvalId] = req
        }
    }

    /**
     * Add or update an approval from an `approval.request` push event.
     */
    fun onRequest(req: ApprovalRequest) {
        entries[req.approvalId] = req
    }

    /**
     * Handle `approval.decided` by dropping the entry from queue.
     */
    fun onDecided(approvalId: String) {
        entries.remove(approvalId)
    }

    /**
     * Handle `approval.expired` by dropping the entry from queue.
     */
    fun onExpired(approvalId: String) {
        entries.remove(approvalId)
    }

    /**
     * Remove an approval locally (e.g. during deferred decline).
     */
    fun remove(approvalId: String): ApprovalRequest? {
        return entries.remove(approvalId)
    }

    /**
     * Restore an approval back (e.g. if Undo is clicked).
     */
    fun restore(req: ApprovalRequest) {
        entries[req.approvalId] = req
    }

    /**
     * Get ordered pending approvals.
     */
    fun getOrdered(): List<ApprovalRequest> {
        return entries.values.sortedWith(
            compareBy<ApprovalRequest> { req ->
                val isExt = req.kind.lowercase() in listOf("ext", "external")
                val hasExpiry = req.expiresAt > 0
                if (isExt && hasExpiry) 0 else if (isExt) 1 else if (hasExpiry) 2 else 3
            }.thenBy { req ->
                if (req.expiresAt > 0) req.expiresAt else Long.MAX_VALUE
            }.thenBy { it.approvalId }
        )
    }

    fun size(): Int = entries.size

    fun isEmpty(): Boolean = entries.isEmpty()

    fun get(approvalId: String): ApprovalRequest? = entries[approvalId]
}
