package com.pocketagents.unit

import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.asks.ApprovalQueue
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ApprovalQueueTest {

    private fun createRequest(
        id: String,
        kind: String = "write",
        expiresAt: Long = 0L,
        summary: String = "Test summary",
    ) = ApprovalRequest(
        approvalId = id,
        taskId = "task-$id",
        runId = "run-$id",
        kind = kind,
        toolName = "tool_$id",
        summary = summary,
        payload = JSONObject(),
        expiresAt = expiresAt,
        policy = "prompt",
        notify = true,
    )

    @Test
    fun `initial queue is empty`() {
        val queue = ApprovalQueue()
        assertTrue(queue.isEmpty())
        assertEquals(0, queue.size())
        assertEquals(emptyList<ApprovalRequest>(), queue.getOrdered())
    }

    @Test
    fun `onRequest adds an entry`() {
        val queue = ApprovalQueue()
        val req = createRequest("a1")
        queue.onRequest(req)
        assertEquals(1, queue.size())
        assertEquals(req, queue.get("a1"))
    }

    @Test
    fun `onRequest deduplicates by approvalId`() {
        val queue = ApprovalQueue()
        val req1 = createRequest("a1", summary = "first")
        val req2 = createRequest("a1", summary = "second")
        queue.onRequest(req1)
        queue.onRequest(req2)
        assertEquals(1, queue.size())
        assertEquals("second", queue.get("a1")?.summary)
    }

    @Test
    fun `onDecided removes entry`() {
        val queue = ApprovalQueue()
        queue.onRequest(createRequest("a1"))
        queue.onDecided("a1")
        assertEquals(0, queue.size())
        assertNull(queue.get("a1"))
    }

    @Test
    fun `onExpired removes entry`() {
        val queue = ApprovalQueue()
        queue.onRequest(createRequest("a1"))
        queue.onExpired("a1")
        assertEquals(0, queue.size())
        assertNull(queue.get("a1"))
    }

    @Test
    fun `remove and restore for undo workflow`() {
        val queue = ApprovalQueue()
        val req = createRequest("a1")
        queue.onRequest(req)
        val removed = queue.remove("a1")
        assertEquals(req, removed)
        assertEquals(0, queue.size())

        queue.restore(removed!!)
        assertEquals(1, queue.size())
        assertEquals(req, queue.get("a1"))
    }

    @Test
    fun `onSnapshot replaces entire queue`() {
        val queue = ApprovalQueue()
        queue.onRequest(createRequest("old-1"))
        queue.onRequest(createRequest("old-2"))

        val snapshot = listOf(createRequest("new-1"), createRequest("new-2"))
        queue.onSnapshot(snapshot)

        assertEquals(2, queue.size())
        assertNull(queue.get("old-1"))
        assertNull(queue.get("old-2"))
        assertNotNull(queue.get("new-1"))
        assertNotNull(queue.get("new-2"))
    }

    @Test
    fun `order external with expiry ranks first sorted by earliest expiry`() {
        val queue = ApprovalQueue()
        val extLater = createRequest("ext-later", kind = "ext", expiresAt = 5000L)
        val extEarlier = createRequest("ext-earlier", kind = "ext", expiresAt = 2000L)
        val normal = createRequest("normal", kind = "write", expiresAt = 1000L)

        queue.onRequest(extLater)
        queue.onRequest(normal)
        queue.onRequest(extEarlier)

        val ordered = queue.getOrdered()
        assertEquals(3, ordered.size)
        assertEquals("ext-earlier", ordered[0].approvalId)
        assertEquals("ext-later", ordered[1].approvalId)
        assertEquals("normal", ordered[2].approvalId)
    }

    @Test
    fun `order external without expiry ranks before normal with expiry`() {
        val queue = ApprovalQueue()
        val extNoExpiry = createRequest("ext-no-exp", kind = "ext", expiresAt = 0L)
        val normalWithExp = createRequest("normal-exp", kind = "write", expiresAt = 5000L)

        queue.onRequest(normalWithExp)
        queue.onRequest(extNoExpiry)

        val ordered = queue.getOrdered()
        assertEquals("ext-no-exp", ordered[0].approvalId)
        assertEquals("normal-exp", ordered[1].approvalId)
    }

    @Test
    fun `order normal with expiry ranks before normal without expiry`() {
        val queue = ApprovalQueue()
        val normalNoExp = createRequest("normal-no-exp", kind = "write", expiresAt = 0L)
        val normalWithExp = createRequest("normal-exp", kind = "write", expiresAt = 5000L)

        queue.onRequest(normalNoExp)
        queue.onRequest(normalWithExp)

        val ordered = queue.getOrdered()
        assertEquals("normal-exp", ordered[0].approvalId)
        assertEquals("normal-no-exp", ordered[1].approvalId)
    }

    @Test
    fun `tie breaker on approvals without expiry uses approvalId order`() {
        val queue = ApprovalQueue()
        val reqB = createRequest("b", kind = "write", expiresAt = 0L)
        val reqA = createRequest("a", kind = "write", expiresAt = 0L)

        queue.onRequest(reqB)
        queue.onRequest(reqA)

        val ordered = queue.getOrdered()
        assertEquals("a", ordered[0].approvalId)
        assertEquals("b", ordered[1].approvalId)
    }

    @Test
    fun `deciding non-existent approval is safe no-op`() {
        val queue = ApprovalQueue()
        queue.onDecided("missing")
        assertEquals(0, queue.size())
    }
}
