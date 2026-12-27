package com.pocketagents.unit

import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.asks.DeferredDeclineController
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeferredDeclineTest {

    private fun createRequest(
        id: String,
        expiresAt: Long = 0L,
    ) = ApprovalRequest(
        approvalId = id,
        taskId = "task-$id",
        runId = "run-$id",
        kind = "write",
        toolName = "tool_$id",
        summary = "Test summary",
        payload = JSONObject(),
        expiresAt = expiresAt,
        policy = "prompt",
        notify = true,
    )

    @Test
    fun `undo within 5s sends nothing and restores request`() {
        var currentTime = 1000L
        val sentDeclines = mutableListOf<String>()
        val controller = DeferredDeclineController(
            clock = { currentTime },
            sendDecline = { sentDeclines.add(it) },
        )

        val req = createRequest("a1", expiresAt = 60_000L)
        val hasUndo = controller.decline(req)
        assertTrue(hasUndo)
        assertEquals(0, sentDeclines.size)

        // Advance 2 seconds
        currentTime += 2000L
        controller.tick()
        assertEquals(0, sentDeclines.size)

        // Undo
        val restored = controller.undo("a1")
        assertNotNull(restored)
        assertEquals("a1", restored?.approvalId)

        // Advance past 5s
        currentTime += 4000L
        controller.tick()
        assertEquals(0, sentDeclines.size)
    }

    @Test
    fun `timeout after 5s sends exactly one decline`() {
        var currentTime = 1000L
        val sentDeclines = mutableListOf<String>()
        val controller = DeferredDeclineController(
            clock = { currentTime },
            sendDecline = { sentDeclines.add(it) },
        )

        val req = createRequest("a1", expiresAt = 60_000L)
        controller.decline(req)
        assertEquals(0, sentDeclines.size)

        // Advance 5.1s
        currentTime += 5100L
        val flushed = controller.tick()
        assertEquals(listOf("a1"), flushed)
        assertEquals(listOf("a1"), sentDeclines)

        // Another tick sends nothing further
        currentTime += 1000L
        controller.tick()
        assertEquals(listOf("a1"), sentDeclines)
    }

    @Test
    fun `near expiry within 10s sends immediately without undo`() {
        val currentTime = 1000L
        val sentDeclines = mutableListOf<String>()
        val controller = DeferredDeclineController(
            clock = { currentTime },
            sendDecline = { sentDeclines.add(it) },
        )

        // Expiry in 8 seconds
        val req = createRequest("a1", expiresAt = currentTime + 8000L)
        val hasUndo = controller.decline(req)
        assertFalse(hasUndo)
        assertEquals(listOf("a1"), sentDeclines)
        assertEquals(0, controller.pendingCount())
    }

    @Test
    fun `onStop flushes all pending declines immediately`() {
        val currentTime = 1000L
        val sentDeclines = mutableListOf<String>()
        val controller = DeferredDeclineController(
            clock = { currentTime },
            sendDecline = { sentDeclines.add(it) },
        )

        controller.decline(createRequest("a1", expiresAt = 60_000L))
        controller.decline(createRequest("a2", expiresAt = 60_000L))
        assertEquals(2, controller.pendingCount())
        assertEquals(0, sentDeclines.size)

        controller.onStop()
        assertEquals(2, sentDeclines.size)
        assertTrue(sentDeclines.contains("a1"))
        assertTrue(sentDeclines.contains("a2"))
        assertEquals(0, controller.pendingCount())
    }
}
