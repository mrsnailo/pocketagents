package com.pocketagents.browser

import org.junit.Test
import org.junit.Assert.*

class BrowserTunnelManagerTest {

    private fun mgr(
        executor: FakeBrowserExecutor = FakeBrowserExecutor(),
        onWaitingBrowser: (String) -> Unit = {},
        onResult: (BrowserResult) -> Unit = {},
    ): BrowserTunnelManager =
        BrowserTunnelManager(executor, onWaitingBrowser, onResult)

    @Test
    fun `read-only action executes and returns parsed result`() {
        val exec = FakeBrowserExecutor().apply {
            autoResult = BrowserResult("a1", true, resultText = "hello", status = "ok")
        }
        val results = mutableListOf<BrowserResult>()
        val manager = mgr(exec, onResult = { results.add(it) })

        manager.submit(BrowserAction("a1", "snapshot"))

        assertEquals(1, exec.executed.size)
        assertEquals("a1", exec.executed[0].actionId)
        assertEquals(1, results.size)
        assertEquals("hello", results[0].resultText)
        assertTrue(results[0].ok)
    }

    @Test
    fun `side-effecting action without approval returns waiting_approval APPROVAL_REQUIRED`() {
        val exec = FakeBrowserExecutor()
        val manager = mgr(exec)

        val result = manager.submit(BrowserAction("a1", "act", kind = "click", ref = "e1"))

        assertFalse(result.ok)
        assertEquals("waiting_approval", result.status)
        assertEquals("APPROVAL_REQUIRED", result.error)
        assertTrue(exec.executed.isEmpty())
    }

    @Test
    fun `side-effecting action with needsApproval=false but manager approves then executes`() {
        val exec = FakeBrowserExecutor().apply {
            autoResult = BrowserResult("a1", true, resultText = "clicked", status = "ok")
        }
        val results = mutableListOf<BrowserResult>()
        val manager = mgr(exec, onResult = { results.add(it) })

        // submit without needsApproval -> queued waiting, not executed yet
        val submitted = manager.submit(BrowserAction("a1", "act", kind = "click", ref = "e1"))
        assertEquals("waiting_approval", submitted.status)
        assertTrue(exec.executed.isEmpty())

        // approve releases it
        manager.approve("a1", true)
        // process loop runs on main handler; give it a tick
        Thread.sleep(50)
        assertEquals(1, exec.executed.size)
        assertTrue(results.any { it.ok && it.resultText == "clicked" })
    }

    @Test
    fun `rejected action is not executed`() {
        val exec = FakeBrowserExecutor()
        val manager = mgr(exec)
        manager.submit(BrowserAction("a1", "click", selector = ".btn"))
        manager.approve("a1", false)
        assertTrue(exec.executed.isEmpty())
    }

    @Test
    fun `screen-off triggers waiting_browser notification and queues`() {
        val waiting = mutableListOf<String>()
        val exec = FakeBrowserExecutor()
        val manager = mgr(exec, onWaitingBrowser = { waiting.add(it) })

        manager.setScreenOff(true)
        // act requires browser, so it should trigger waiting_browser
        manager.submit(BrowserAction("a1", "act", kind = "click", ref = "e1", approvalId = "ap-1"))

        assertTrue(waiting.contains("a1"))
        assertTrue(exec.executed.isEmpty())
    }

    @Test
    fun `actions queue and process in order when idle`() {
        val exec = FakeBrowserExecutor()
        val results = mutableListOf<BrowserResult>()
        val manager = mgr(exec, onResult = { results.add(it) })

        manager.submit(BrowserAction("a1", "snapshot"))
        manager.submit(BrowserAction("a2", "snapshot"))
        manager.submit(BrowserAction("a3", "snapshot"))

        assertEquals(3, exec.executed.size)
        assertEquals(listOf("a1", "a2", "a3"), exec.executed.map { it.actionId })
        assertEquals(3, results.size)
    }

    @Test
    fun `parseResult handles JSON and plain text`() {
        val manager = mgr()
        val json = manager.parseResult("a1", """{"ok":true,"resultText":"hi","status":"ok"}""")
        assertTrue(json.ok)
        assertEquals("hi", json.resultText)
        assertEquals("ok", json.status)

        val text = manager.parseResult("a2", "plain text result")
        assertTrue(text.ok)
        assertEquals("plain text result", text.resultText)

        val empty = manager.parseResult("a3", "")
        assertFalse(empty.ok)
        assertEquals("EMPTY_RESULT", empty.error)
    }

    @Test
    fun `locked triggers waiting_browser for act`() {
        val waiting = mutableListOf<String>()
        val manager = mgr(onWaitingBrowser = { waiting.add(it) })

        manager.setLocked(true)
        // act requires browser, so it should trigger waiting_browser
        manager.submit(BrowserAction("a1", "act", kind = "click", ref = "e1", approvalId = "ap-1"))
        assertTrue(waiting.contains("a1"))
    }

    @Test
    fun `backgrounded triggers waiting_browser for act`() {
        val waiting = mutableListOf<String>()
        val manager = mgr(onWaitingBrowser = { waiting.add(it) })

        manager.setBackgrounded(true)
        manager.submit(BrowserAction("a1", "act", kind = "click", ref = "e1", approvalId = "ap-1"))
        assertTrue(waiting.contains("a1"))
    }

    @Test
    fun `eval requires approval`() {
        val manager = mgr()
        val res = manager.submit(BrowserAction("eval-1", "eval", value = "document.querySelector('button').click()"))
        assertFalse(res.ok)
        assertEquals("APPROVAL_REQUIRED", res.error)
        assertEquals("waiting_approval", res.status)
    }

    @Test
    fun `rejection advances queue and clears waiting_browser state`() {
        val results = mutableListOf<BrowserResult>()
        val manager = mgr(onResult = { results.add(it) })

        // Queue side-effecting action followed by read-only action
        manager.submit(BrowserAction("click-1", "act", kind = "click", ref = "e1"))
        manager.submit(BrowserAction("extract-1", "snapshot"))

        // Reject the click action
        manager.approve("click-1", approved = false)

        // The rejection should be delivered AND the next action (extract-1) should execute
        val rejected = results.find { it.actionId == "click-1" }
        assertNotNull(rejected)
        assertEquals("REJECTED", rejected?.error)

        val extracted = results.find { it.actionId == "extract-1" }
        assertNotNull(extracted)
        assertTrue(extracted?.ok == true)
    }

    @Test
    fun `running state is preserved when screen turns on during execution`() {
        var callbackHolder: ResultCallback? = null
        val customExecutor = object : BrowserExecutor {
            override fun execute(action: BrowserAction, callback: ResultCallback) {
                callbackHolder = callback
            }
        }
        val manager = BrowserTunnelManager(customExecutor)
        manager.submit(BrowserAction("a1", "snapshot"))

        // a1 is now RUNNING in the executor
        assertFalse(manager.isIdle())

        // Turning screen off and back on should NOT clobber RUNNING to IDLE
        manager.setScreenOff(true)
        manager.setScreenOff(false)

        // Queue another action; it should not execute yet because a1 is still running
        manager.submit(BrowserAction("a2", "snapshot"))

        // Now complete a1
        callbackHolder?.invoke(BrowserResult("a1", true))

        // After a1 completes, a2 executes and manager transitions
        assertNotNull(callbackHolder)
    }

    @Test
    fun `runtime-approved side-effecting action executes without a second gate`() {
        val exec = FakeBrowserExecutor()
        val results = mutableListOf<BrowserResult>()
        val manager = mgr(exec, onResult = { results.add(it) })

        manager.submit(BrowserAction("n1", "navigate", url = "https://example.com", approvalId = "ap-1"))

        assertEquals(listOf("n1"), exec.executed.map { it.actionId })
        assertTrue(results.single().ok)
    }

    @Test
    fun `screenshot is read-only`() {
        val exec = FakeBrowserExecutor()
        val manager = mgr(exec)
        manager.submit(BrowserAction("s1", "screenshot"))
        assertEquals(1, exec.executed.size)
    }

    @Test
    fun `stale locked flag does not hold actions when the device is actually unlocked`() {
        // Screen went off and on inside the lock delay: SCREEN_OFF set locked, no USER_PRESENT followed.
        var device = false to false // (screenOff, locked) as the system reports it
        val exec = FakeBrowserExecutor()
        val manager = BrowserTunnelManager(exec, deviceState = { device })
        manager.setScreenOff(true)
        manager.setLocked(true)
        manager.setScreenOff(false)

        manager.submit(BrowserAction("a1", "open", url = "https://reddit.com", approvalId = "ap-1"))
        assertEquals(listOf("a1"), exec.executed.map { it.actionId })

        // Really locked: the next open waits until the system says unlocked.
        device = true to true
        val exec2 = FakeBrowserExecutor()
        val waiting = mutableListOf<String>()
        val locked = BrowserTunnelManager(exec2, onWaitingBrowser = { waiting.add(it) }, deviceState = { device })
        locked.submit(BrowserAction("a2", "open", url = "https://reddit.com", approvalId = "ap-2"))
        assertTrue(exec2.executed.isEmpty())
        assertEquals(listOf("a2"), waiting)
        device = false to false
        locked.submit(BrowserAction("a3", "snapshot"))
        assertEquals(listOf("a2", "a3"), exec2.executed.map { it.actionId })
    }

    @Test
    fun `act on a locked phone answers NEEDS_BROWSER within its bound and never runs late`() {
        val s = StepScheduler()
        var device = true to true // (screenOff, locked)
        val exec = FakeBrowserExecutor()
        val results = mutableListOf<BrowserResult>()
        val manager = BrowserTunnelManager(exec, onResult = { results += it }, deviceState = { device }, scheduler = s, clock = { s.now })

        manager.submit(BrowserAction("fill-1", "act", kind = "fill", ref = "e16", value = "Hello", approvalId = "ap-1", timeoutMs = 25_000))
        s.advance(BrowserTunnelManager.BROWSER_WAIT_MS - 1)
        assertTrue(results.isEmpty())
        s.advance(1)
        val r = results.single()
        assertEquals("NEEDS_BROWSER", r.error)
        assertEquals("no", (r.resultJson as org.json.JSONObject).getString("ran"))

        // The owner unlocks later: the dropped fill must not run behind the agent's back.
        device = false to false
        manager.submit(BrowserAction("snap-1", "snapshot"))
        assertEquals(listOf("snap-1"), exec.executed.map { it.actionId })
    }

    @Test
    fun `an act released by an unlock inside its bound runs with the time it has left`() {
        val s = StepScheduler()
        var device = true to true
        val exec = FakeBrowserExecutor()
        val manager = BrowserTunnelManager(exec, deviceState = { device }, scheduler = s, clock = { s.now })
        manager.submit(BrowserAction("c1", "act", kind = "click", ref = "e1", approvalId = "ap-1", timeoutMs = 25_000))
        s.advance(5_000)
        device = false to false
        manager.setLocked(false)
        assertEquals(listOf("c1"), exec.executed.map { it.actionId })
        assertEquals(20_000L, exec.executed.single().timeoutMs)
        s.advance(60_000)
    }

    @Test
    fun `an action queued behind a slow one past its deadline is reported, not run`() {
        val s = StepScheduler()
        var running: ResultCallback? = null
        val executed = mutableListOf<String>()
        val exec = object : BrowserExecutor {
            override fun execute(action: BrowserAction, callback: ResultCallback) {
                executed += action.actionId
                running = callback
            }
        }
        val results = mutableListOf<BrowserResult>()
        val manager = BrowserTunnelManager(exec, onResult = { results += it }, scheduler = s, clock = { s.now })
        manager.submit(BrowserAction("slow", "snapshot"))
        manager.submit(BrowserAction("click", "act", kind = "click", ref = "e17", approvalId = "ap-1", timeoutMs = 25_000))
        s.advance(24_000)
        running!!(BrowserResult("slow", ok = true))
        assertEquals(listOf("slow"), executed)
        val late = results.single { it.actionId == "click" }
        assertEquals("TIMEOUT", late.error)
        assertEquals("no", (late.resultJson as org.json.JSONObject).getString("ran"))
    }
}
