package com.pocketagents.browser

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveViewPresentationTest {
    private val base = LiveTaskState("t", agentName = "Research Scout")
    private val P = LiveViewPresentation

    @Test
    fun `phase covers pending, starting, live, closed and gone`() {
        assertEquals(LiveViewPhase.WaitingApproval, P.phase(base.copy(pending = true), hasPage = false))
        assertEquals(LiveViewPhase.WaitingApproval, P.phase(base.copy(pending = true), hasPage = null))
        assertEquals(LiveViewPhase.Starting, P.phase(base, hasPage = null))
        assertEquals(LiveViewPhase.Starting, P.phase(base.copy(starting = true), hasPage = false))
        assertEquals(LiveViewPhase.Live("AGENT"), P.phase(base, hasPage = true))
        assertEquals(LiveViewPhase.Live("PAUSED"), P.phase(base.copy(mode = "PAUSED"), hasPage = true))
        assertEquals(LiveViewPhase.Live("HUMAN"), P.phase(base.copy(mode = "HUMAN"), hasPage = true))
        assertEquals(LiveViewPhase.PageGone, P.phase(base, hasPage = false))
        // Closed wins even while the page is still attached.
        assertEquals(LiveViewPhase.Closed(ClosedKind.STOPPED), P.phase(base.copy(mode = "CLOSED", closeReason = "stop"), hasPage = true))
    }

    @Test
    fun `close reasons map to what the owner reads`() {
        assertEquals(ClosedKind.STOPPED, P.closedKind("stop"))
        assertEquals(ClosedKind.STOPPED, P.closedKind("owner_stop"))
        assertEquals(ClosedKind.EXPIRED, P.closedKind("task_expiry"))
        assertEquals(ClosedKind.EXPIRED, P.closedKind("timeout"))
        assertEquals(ClosedKind.EXPIRED, P.closedKind("idle"))
        assertEquals(ClosedKind.RESTARTED, P.closedKind("restart"))
        assertEquals(ClosedKind.RESTARTED, P.closedKind("stale"))
        assertEquals(ClosedKind.DECLINED, P.closedKind(LiveTaskReducer.DECLINED))
        assertEquals(ClosedKind.FINISHED, P.closedKind("browser_close"))
        assertEquals(ClosedKind.FINISHED, P.closedKind(null))
        assertEquals(ClosedKind.FINISHED, P.closedKind("something_new"))
    }

    @Test
    fun `empty copy explains each non-live phase and never says no longer open while waiting`() {
        val s = base.copy(url = "https://www.example.com/a")
        assertNull(P.emptyCopy(LiveViewPhase.Live("AGENT"), s))
        val waiting = P.emptyCopy(LiveViewPhase.WaitingApproval, base.copy(pending = true))!!
        assertEquals("Waiting for approval", waiting.title)
        assertTrue(waiting.body.startsWith("Research Scout asked to browse the web"))
        assertEquals("Starting browser…", P.emptyCopy(LiveViewPhase.Starting, s)!!.title)
        assertEquals("Browsing finished", P.emptyCopy(LiveViewPhase.Closed(ClosedKind.FINISHED), s)!!.title)
        assertEquals("You stopped this task", P.emptyCopy(LiveViewPhase.Closed(ClosedKind.STOPPED), s)!!.title)
        assertEquals("Browsing time ran out", P.emptyCopy(LiveViewPhase.Closed(ClosedKind.EXPIRED), s)!!.title)
        assertEquals("The browser restarted", P.emptyCopy(LiveViewPhase.Closed(ClosedKind.RESTARTED), s)!!.title)
        assertEquals("Not approved", P.emptyCopy(LiveViewPhase.Closed(ClosedKind.DECLINED), s)!!.title)
        assertEquals("This page is no longer open", P.emptyCopy(LiveViewPhase.PageGone, s)!!.title)
        assertTrue(P.emptyCopy(LiveViewPhase.Closed(ClosedKind.STOPPED), LiveTaskState("t"))!!.body.startsWith("The agent"))
    }

    @Test
    fun `mode strip copy per mode`() {
        assertEquals("Research Scout is browsing" to "Clicked “More”", P.strip(base.copy(lastStep = "Clicked “More”")))
        assertEquals("Research Scout is browsing" to "Working on the page…", P.strip(base))
        assertEquals("You're in control" to "Research Scout waits until you hand back.", P.strip(base.copy(mode = "HUMAN")))
        val paused = base.copy(mode = "PAUSED", takeoverReason = "login", url = "https://example.com/login")
        assertEquals("Research Scout needs you" to "Log in on example.com", P.strip(paused))
    }

    @Test
    fun `address, lock, load bar and page count`() {
        assertEquals("Not started", P.addressLabel(LiveViewPhase.WaitingApproval, base))
        assertEquals("Starting…", P.addressLabel(LiveViewPhase.Starting, base))
        assertEquals("No page", P.addressLabel(LiveViewPhase.PageGone, base))
        assertEquals("Loading…", P.addressLabel(LiveViewPhase.Live("AGENT"), base))
        val page = base.copy(url = "https://www.example.com/x")
        assertEquals("example.com", P.addressLabel(LiveViewPhase.Live("AGENT"), page))
        assertTrue(P.isSecure(page))
        assertFalse(P.isSecure(base.copy(url = "http://example.com")))
        assertFalse(P.isSecure(base))

        val live = LiveViewPhase.Live("AGENT")
        assertEquals(0.4f, P.loadFraction(live, page.copy(loadProgress = 40))!!, 0.0001f)
        assertEquals(0.05f, P.loadFraction(live, page.copy(loadProgress = 0))!!, 0.0001f)
        assertNull(P.loadFraction(live, page))
        assertNull(P.loadFraction(LiveViewPhase.Closed(ClosedKind.FINISHED), page.copy(loadProgress = 40)))

        assertNull(P.tabsLabel(base))
        assertEquals("3 pages open", P.tabsLabel(base.copy(tabCount = 3)))
    }

    @Test
    fun `reducer tracks approval, start-up, progress and close reasons`() {
        var s = base.copy(pending = true)
        s = LiveTaskReducer.applyApproved(s)
        assertFalse(s.pending)
        assertTrue(s.starting)
        s = LiveTaskReducer.applyProgress(s, 30)
        assertEquals(30, s.loadProgress)
        assertTrue(LiveViewAttach.shouldRetry(s))
        s = LiveTaskReducer.applyPage(s, "https://example.com", "Example")
        assertFalse(s.starting)
        s = LiveTaskReducer.applyProgress(s, 100)
        assertNull(s.loadProgress)
        assertSame(s, LiveTaskReducer.applyProgress(s, 100))

        // A close while still pending means the request was declined or expired.
        val declined = LiveTaskReducer.applyClose(base.copy(pending = true))
        assertEquals("CLOSED", declined.mode)
        assertEquals(LiveTaskReducer.DECLINED, declined.closeReason)
        assertFalse(LiveViewAttach.shouldRetry(declined.copy(url = "https://example.com")))

        // The mode frame's reason is kept; a later close frame does not erase it.
        val stopped = LiveTaskReducer.applyClose(LiveTaskReducer.applyMode(base, "CLOSED", "stop"))
        assertEquals("stop", stopped.closeReason)

        // Page closed first (executor), then the runtime says why.
        val late = LiveTaskReducer.applyMode(base.copy(mode = "CLOSED"), "CLOSED", "task_expiry")
        assertEquals("task_expiry", late.closeReason)
        assertEquals("task_expiry", LiveTaskReducer.applyMode(late, "CLOSED", "stop").closeReason)

        // Approval after close never reopens.
        assertEquals("CLOSED", LiveTaskReducer.applyApproved(stopped).mode)
        assertFalse(LiveViewAttach.shouldRetry(base))
    }
}
