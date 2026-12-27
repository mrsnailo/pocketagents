package com.pocketagents.browser

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BrowserHostClientTest {

    /** Manual clock: tasks run only when the test advances time. */
    private class ManualScheduler : DelayScheduler {
        private data class Task(val at: Long, val block: () -> Unit, var cancelled: Boolean = false)
        private val tasks = mutableListOf<Task>()
        var now = 0L
        override fun schedule(delayMs: Long, block: () -> Unit): () -> Unit {
            val task = Task(now + delayMs, block)
            tasks += task
            return { task.cancelled = true }
        }
        fun advance(ms: Long) {
            now += ms
            while (true) {
                val due = tasks.filter { !it.cancelled && it.at <= now }.minByOrNull { it.at } ?: break
                tasks.remove(due)
                due.block()
            }
        }
    }

    private class FakeChannel : BrowserHostChannel {
        var connects = 0
        var disconnects = 0
        var sendSucceeds = true
        val sent = mutableListOf<JSONObject>()
        var onConnected: () -> Unit = {}
        var onDisconnected: () -> Unit = {}
        var onResult: (String) -> Unit = {}
        var onSettingsResponse: (String) -> Unit = {}
        override fun connect(onConnected: () -> Unit, onDisconnected: () -> Unit, onResult: (String) -> Unit, onSettingsResponse: (String) -> Unit) {
            connects++
            this.onConnected = onConnected
            this.onDisconnected = onDisconnected
            this.onResult = onResult
            this.onSettingsResponse = onSettingsResponse
        }
        override fun send(actionJson: String): Boolean {
            if (!sendSucceeds) return false
            sent += JSONObject(actionJson)
            return true
        }
        override fun sendTaskScope(taskId: String, taskScopeJson: String): Boolean {
            return sendSucceeds
        }
        val sentSettings = mutableListOf<JSONObject>()
        override fun sendSettings(settingsJson: String): Boolean {
            if (!sendSucceeds) return false
            sentSettings += JSONObject(settingsJson)
            return true
        }
        override fun disconnect() { disconnects++ }
        fun reply(actionId: String, text: String = "ok") =
            onResult(BrowserFrames.resultToJson(BrowserResult(actionId, true, resultText = text, status = "ok")).toString())
    }

    private val scheduler = ManualScheduler()
    private val channel = FakeChannel()
    private val client = BrowserHostClient(channel, scheduler, idleMs = 120_000)
    private val results = mutableListOf<BrowserResult>()

    private fun run(id: String, timeoutMs: Long = 30_000) =
        client.execute(BrowserAction(id, "extract", timeoutMs = timeoutMs)) { results += it }

    private val settingsFailures = mutableListOf<String>()
    private val settingsReplies = mutableListOf<String>()

    private fun capabilities(id: String = "cap-1") =
        client.requestSettings(id, JSONObject().put("type", "settings_capabilities").put("requestId", id).toString()) { settingsFailures += it }

    private fun settingsReply(id: String) =
        channel.onSettingsResponse(JSONObject().put("id", id).put("type", "browser.settings.capabilities.response")
            .put("payload", JSONObject().put("multiProfileSupport", "supported")).toString())

    @Test
    fun `settings query binds the idle host on demand and delivers the reply`() {
        client.setSettingsResponseHandler { settingsReplies += it }
        capabilities()
        assertEquals("an idle host is bound instead of dropping the query", 1, channel.connects)
        assertTrue(channel.sentSettings.isEmpty())
        channel.onConnected()
        assertEquals("settings_capabilities", channel.sentSettings.single().getString("type"))
        settingsReply("cap-1")
        assertEquals(1, settingsReplies.size)
        assertEquals(0, client.pendingSettingsCount)
        scheduler.advance(BrowserHostClient.SETTINGS_TIMEOUT_MS)
        assertTrue("a settled query never reports a timeout", settingsFailures.isEmpty())
    }

    @Test
    fun `settings query that never binds times out with a failure instead of spinning`() {
        capabilities()
        scheduler.advance(BrowserHostClient.SETTINGS_TIMEOUT_MS - 1)
        assertTrue(settingsFailures.isEmpty())
        scheduler.advance(1)
        assertEquals(listOf("TIMEOUT"), settingsFailures)
        assertEquals(0, client.pendingSettingsCount)
        assertEquals("the stuck bind is released", 1, channel.disconnects)
        // Retry rebinds from scratch and succeeds.
        capabilities("cap-2")
        assertEquals(2, channel.connects)
        channel.onConnected()
        assertEquals(listOf("cap-2"), channel.sentSettings.map { it.getString("requestId") })
    }

    @Test
    fun `settings query fails when the host dies before replying`() {
        capabilities()
        channel.onConnected()
        channel.onDisconnected()
        assertEquals(listOf("BROWSER_HOST_GONE"), settingsFailures)
        scheduler.advance(BrowserHostClient.SETTINGS_TIMEOUT_MS)
        assertEquals("the timeout is cancelled once failed", 1, settingsFailures.size)
    }

    @Test
    fun `pending settings query keeps the host bound past the idle window`() {
        capabilities()
        channel.onConnected()
        scheduler.advance(9_000)
        assertEquals(0, channel.disconnects)
        settingsReply("cap-1")
        scheduler.advance(120_000)
        assertEquals(1, channel.disconnects)
    }

    @Test
    fun `queues actions while binding and flushes them on connect`() {
        run("a1")
        run("a2")
        assertEquals(1, channel.connects)
        assertTrue(channel.sent.isEmpty())
        channel.onConnected()
        assertEquals(listOf("a1", "a2"), channel.sent.map { it.getString("actionId") })
    }

    @Test
    fun `delivers host results to the matching callback`() {
        run("a1")
        channel.onConnected()
        channel.reply("a1", "Page: Example")
        assertEquals(1, results.size)
        assertEquals("Page: Example", results[0].resultText)
        assertEquals(0, client.pendingCount)
    }

    @Test
    fun `times out an action the host never answers`() {
        run("a1", timeoutMs = 10_000)
        channel.onConnected()
        scheduler.advance(14_999)
        assertTrue(results.isEmpty())
        scheduler.advance(1)
        assertEquals("TIMEOUT", results.single().error)
        assertEquals("timeout", results.single().status)
        // A late reply after the timeout is ignored.
        channel.reply("a1")
        assertEquals(1, results.size)
    }

    @Test
    fun `host death fails every in-flight action and the next action rebinds`() {
        run("a1")
        run("a2")
        channel.onConnected()
        channel.onDisconnected()
        assertEquals(listOf("BROWSER_HOST_GONE", "BROWSER_HOST_GONE"), results.map { it.error })
        assertFalse(client.isConnected)
        run("a3")
        assertEquals(2, channel.connects)
    }

    @Test
    fun `failed send is treated as host loss`() {
        run("a1")
        channel.sendSucceeds = false
        channel.onConnected()
        assertEquals("BROWSER_HOST_GONE", results.single().error)
    }

    @Test
    fun `unbinds after idle with nothing pending and new work cancels the idle timer`() {
        run("a1")
        channel.onConnected()
        channel.reply("a1")
        scheduler.advance(60_000)
        run("a2") // resets idle
        channel.reply("a2")
        scheduler.advance(119_999)
        assertEquals(0, channel.disconnects)
        scheduler.advance(1)
        assertEquals(1, channel.disconnects)
        assertFalse(client.isConnected)
    }

    @Test
    fun `an open task keeps the host bound past the normal idle window until it closes`() {
        client.execute(BrowserAction("o1", BrowserActionKinds.OPEN, taskId = "t1")) { results += it }
        channel.onConnected()
        channel.reply("o1")
        // Owner is logging in: no traffic for well over the normal idle window.
        scheduler.advance(10 * 60_000)
        assertEquals(0, channel.disconnects)
        assertTrue(client.isConnected)
        client.execute(BrowserAction("c1", BrowserActionKinds.CLOSE, taskId = "t1")) { results += it }
        channel.reply("c1")
        scheduler.advance(120_000)
        assertEquals(1, channel.disconnects)
    }

    @Test
    fun `an abandoned open task is still released after the open-task idle cap`() {
        client.execute(BrowserAction("o1", BrowserActionKinds.OPEN, taskId = "t1")) { results += it }
        channel.onConnected()
        channel.reply("o1")
        scheduler.advance(BrowserHostClient.OPEN_TASK_IDLE_MS - 1)
        assertEquals(0, channel.disconnects)
        scheduler.advance(1)
        assertEquals(1, channel.disconnects)
    }

    @Test
    fun `shutdown fails pending work and unbinds`() {
        run("a1")
        channel.onConnected()
        client.shutdown()
        assertEquals("BROWSER_CLOSED", results.single().error)
        assertEquals(1, channel.disconnects)
    }
}
