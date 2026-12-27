package com.pocketagents.ui.asks

import com.pocketagents.approvals.ApprovalRequest

/**
 * Controller for deferred decline with Undo window per spec §R4:
 *
 * - Decline removes the card locally and starts a 5-second countdown.
 * - Undo restores the card and cancels the timer.
 * - If the ask expires in <= 10 seconds, decline is sent immediately without Undo.
 * - If the 5-second timer expires, decline is sent.
 * - If app goes to background (`onStop`), any pending declines are flushed immediately.
 */
class DeferredDeclineController(
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val sendDecline: (String) -> Unit,
) {
    data class PendingDecline(
        val request: ApprovalRequest,
        val scheduledSendAt: Long,
    )

    private val pendingDeclines = mutableMapOf<String, PendingDecline>()

    /**
     * Start a deferred decline. Returns true if queued with Undo window,
     * or false if sent immediately (due to imminent expiry <= 10s).
     */
    fun decline(request: ApprovalRequest): Boolean {
        val now = clock()
        val timeToExpiry = if (request.expiresAt > 0) request.expiresAt - now else Long.MAX_VALUE

        if (timeToExpiry <= 10_000L) {
            // Imminent expiry: send immediately, no undo
            sendDecline(request.approvalId)
            return false
        }

        // Queue with 5s delay
        pendingDeclines[request.approvalId] = PendingDecline(
            request = request,
            scheduledSendAt = now + 5000L,
        )
        return true
    }

    /**
     * User tapped Undo: cancel the pending decline and return the request to be restored to queue.
     */
    fun undo(approvalId: String): ApprovalRequest? {
        val entry = pendingDeclines.remove(approvalId)
        return entry?.request
    }

    /**
     * Periodic tick (e.g. called from a coroutine or timer): flushes declines that reached their scheduled time.
     */
    fun tick(): List<String> {
        val now = clock()
        val expired = pendingDeclines.filter { it.value.scheduledSendAt <= now }
        for (id in expired.keys) {
            pendingDeclines.remove(id)
            sendDecline(id)
        }
        return expired.keys.toList()
    }

    /**
     * App backgrounded (`onStop`): flush all pending declines immediately.
     */
    fun onStop() {
        val toFlush = pendingDeclines.keys.toList()
        for (id in toFlush) {
            pendingDeclines.remove(id)
            sendDecline(id)
        }
    }

    fun hasPending(approvalId: String): Boolean = pendingDeclines.containsKey(approvalId)

    fun pendingCount(): Int = pendingDeclines.size
}
