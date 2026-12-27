package com.pocketagents.browser

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Manual clock: scheduled blocks run only when the test advances time. */
internal class StepScheduler : DelayScheduler {
    private data class Task(val at: Long, val block: () -> Unit, var cancelled: Boolean = false)
    private val tasks = mutableListOf<Task>()
    var now = 0L
    override fun schedule(delayMs: Long, block: () -> Unit): () -> Unit {
        val task = Task(now + delayMs, block)
        tasks += task
        return { task.cancelled = true }
    }
    fun advance(ms: Long) {
        val until = now + ms
        while (true) {
            val due = tasks.filter { !it.cancelled && it.at <= until }.minByOrNull { it.at } ?: break
            tasks.remove(due)
            now = due.at
            due.block()
        }
        now = until
    }
}

class BrowserWatchdogTest {

    @Test
    fun `OneAnswer delivers the first answer once and drops the deadline`() {
        val s = StepScheduler()
        val got = mutableListOf<BrowserResult>()
        val one = OneAnswer(s, 1_000, { got += it }) { BrowserFrames.error("a", "LATE") }
        one.answer(BrowserResult("a", ok = true))
        one.answer(BrowserResult("a", ok = false, error = "SECOND"))
        s.advance(5_000)
        assertEquals(listOf(true), got.map { it.ok })
    }

    @Test
    fun `OneAnswer answers at the deadline when nothing else does`() {
        val s = StepScheduler()
        val got = mutableListOf<BrowserResult>()
        val one = OneAnswer(s, 1_000, { got += it }) { BrowserFrames.error("a", "LATE") }
        s.advance(999)
        assertTrue(got.isEmpty())
        s.advance(1)
        assertEquals("LATE", got.single().error)
        assertTrue(one.done)
        one.answer(BrowserResult("a", ok = true))
        assertEquals(1, got.size)
    }

    @Test
    fun `askWithRetry asks again when the page drops the answer, then gives up`() {
        val s = StepScheduler()
        var asks = 0
        var gaveUp = 0
        askWithRetry(s, 2_000, 2, ask = { asks++ /* answer lost */ }, onAnswer = { error("no answer expected") }, onGiveUp = { gaveUp++ })
        assertEquals(1, asks)
        s.advance(2_000)
        assertEquals(2, asks)
        s.advance(2_000)
        assertEquals(1, gaveUp)
        s.advance(10_000)
        assertEquals(2, asks)
        assertEquals(1, gaveUp)
    }

    @Test
    fun `askWithRetry takes a late answer from the first ask exactly once`() {
        val s = StepScheduler()
        val replies = mutableListOf<(String?) -> Unit>()
        val answers = mutableListOf<String?>()
        var gaveUp = false
        askWithRetry(s, 2_000, 2, ask = { replies += it }, onAnswer = { answers += it }, onGiveUp = { gaveUp = true })
        s.advance(2_000)
        assertEquals(2, replies.size)
        replies[0]("\"first\"")
        replies[1]("\"second\"")
        s.advance(10_000)
        assertEquals(listOf<String?>("\"first\""), answers)
        assertFalse(gaveUp)
    }

    @Test
    fun `ActGuard reports how far the act got`() {
        val s = StepScheduler()
        val got = mutableListOf<BrowserResult>()
        val guard = ActGuard(s, 21_000, "a1") { got += it }
        guard.stage = ActStage.SENT
        s.advance(21_000)
        val r = got.single()
        assertEquals("PAGE_UNRESPONSIVE", r.error)
        val json = r.resultJson as JSONObject
        assertEquals("unknown", json.getString("ran"))
        assertTrue(json.getString("detail").contains("may or may not have run"))
        assertTrue(guard.done)

        assertEquals("no", (ActGuard.pageUnresponsive("x", ActStage.NOT_STARTED).resultJson as JSONObject).getString("ran"))
        assertTrue(ActGuard.unresponsiveDetail(ActStage.NOT_STARTED).contains("did not run"))
        assertTrue(ActGuard.unresponsiveDetail(ActStage.RAN).contains("the action ran"))
    }

    @Test
    fun `act and wait budgets stay inside the action deadline`() {
        assertEquals(21_000L, WebViewExecutor.actDeadlineMs(25_000))
        assertEquals(26_000L, WebViewExecutor.actDeadlineMs(30_000))
        assertEquals(WebViewExecutor.MIN_ACT_DEADLINE_MS, WebViewExecutor.actDeadlineMs(1_000))
        // A wait without its own timeoutMs used to get 0 ms (optInt's default) and returned at once.
        assertEquals(12_000, WebViewExecutor.waitTimeoutMs(JSONObject().put("waitFor", "settle"), 12_000))
        assertEquals(4_000, WebViewExecutor.waitTimeoutMs(JSONObject().put("timeoutMs", 4_000), 12_000))
        assertEquals(30_000, WebViewExecutor.waitTimeoutMs(null, 90_000))
        assertEquals(2_000L, WebViewExecutor.snapshotAttemptMs(5_000))
        assertEquals(WebViewExecutor.SNAPSHOT_WATCHDOG_MS, WebViewExecutor.snapshotAttemptMs(30_000))
    }

    @Test
    fun `an act answer lost in its own document swap counts as ran`() {
        val opts = JSONObject().put("ref", "e17").put("kind", "click").put("allowCommit", true)
        val r = WebViewExecutor.lostAnswerActResult("a1", opts)
        assertTrue(r.ok)
        val json = r.resultJson as JSONObject
        assertEquals("e17", json.getString("ref"))
        assertTrue(json.getBoolean("commit"))
        assertTrue(json.getBoolean("answerLost"))
        assertNull(json.optString("mark").takeIf { it.isNotEmpty() })
    }
}
