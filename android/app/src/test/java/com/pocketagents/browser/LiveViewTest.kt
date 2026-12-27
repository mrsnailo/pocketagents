package com.pocketagents.browser

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class LiveViewTest {
    @Test
    fun `mode transitions update the live state and closed is terminal`() {
        var s = LiveTaskState("t")
        s = LiveTaskReducer.applyTakeover(s, "login", "Sign in please", "Research Scout")
        assertEquals("PAUSED", s.mode)
        assertEquals("login", s.takeoverReason)
        assertEquals("Research Scout", s.agentName)
        s = LiveTaskReducer.applyMode(s, "HUMAN", "owner")
        assertEquals("HUMAN", s.mode)
        s = LiveTaskReducer.applyMode(s, "AGENT", "hand_back", note = "Logged in")
        assertEquals("AGENT", s.mode)
        assertNull(s.takeoverReason)
        assertEquals("Logged in", s.ownerNote)
        s = LiveTaskReducer.applyMode(s, "bogus")
        assertEquals("AGENT", s.mode)
        s = LiveTaskReducer.applyMode(s, "CLOSED", "stop")
        s = LiveTaskReducer.applyMode(s, "HUMAN")
        assertEquals("CLOSED", s.mode)
    }

    @Test
    fun `a takeover request while the owner already has control keeps YOU`() {
        val s = LiveTaskReducer.applyTakeover(LiveTaskState("t", mode = "HUMAN"), "login", null, null)
        assertEquals("HUMAN", s.mode)
    }

    @Test
    fun `page updates keep known values and derive the domain`() {
        var s = LiveTaskReducer.applyPage(LiveTaskState("t"), "https://www.example.com/login", "Login")
        s = LiveTaskReducer.applyPage(s, null, "Secure area")
        assertEquals("https://www.example.com/login", s.url)
        assertEquals("Secure area", s.title)
        assertEquals("example.com", s.domain)
    }

    @Test
    fun `card status maps to a live mode and mode words`() {
        assertEquals("PAUSED", LiveTaskReducer.modeForCardStatus("needs_you"))
        assertEquals("HUMAN", LiveTaskReducer.modeForCardStatus("owner"))
        assertEquals("AGENT", LiveTaskReducer.modeForCardStatus("active"))
        assertNull(LiveTaskReducer.modeForCardStatus("odd"))
        assertEquals("YOU", liveModeWord("HUMAN"))
        assertEquals("AGENT", liveModeWord("AGENT"))
        assertEquals("PAUSED", liveModeWord("PAUSED"))
    }

    @Test
    fun `browser mode frames match the runtime contract`() {
        val handBack = LiveViewFrames.mode("t1", "AGENT", "hand_back", "  " + "x".repeat(250), at = 5L)
        assertEquals("t1", handBack.getString("taskId"))
        assertEquals("AGENT", handBack.getString("mode"))
        assertEquals("hand_back", handBack.getString("reason"))
        assertEquals(200, handBack.getString("note").length)
        assertEquals(5L, handBack.getLong("at"))
        assertFalse(LiveViewFrames.mode("t1", "HUMAN", "owner", "  ").has("note"))
        assertEquals("stop", LiveViewFrames.mode("t1", "CLOSED", "stop").getString("reason"))
    }

    @Test
    fun `takeover copy for banner and notification`() {
        assertEquals("Research Scout needs you: Log in on example.com", TakeoverCopy.banner("Research Scout", "login", null, "example.com"))
        assertEquals("The agent needs you: Accept cookies", TakeoverCopy.banner(null, "other", "Accept cookies", null))
        val (title, text) = TakeoverCopy.notification("Research Scout", "captcha", null, "example.com")
        assertEquals("Research Scout needs you in the browser", title)
        assertEquals("Solve the CAPTCHA on example.com", text)
        assertEquals("login", TakeoverCopy.reasonWord("login"))
        assertNull(TakeoverCopy.reasonWord("agent_request"))
    }

    @Test
    fun `live ticker sentences and labels`() {
        assertEquals("Clicked “new”", WebViewExecutor.stepSentence("click", "", "new"))
        assertEquals("Typed into a field", WebViewExecutor.stepSentence("fill", "secret", null))
        assertEquals("/item?id=1", WebViewExecutor.pathLabel("https://news.ycombinator.com/item?id=1"))
        assertEquals("news.ycombinator.com", WebViewExecutor.pathLabel("https://news.ycombinator.com/"))
        assertEquals("More", WebViewExecutor.decodeJsString("\"More\""))
        assertNull(WebViewExecutor.decodeJsString("null"))
    }

    @Test
    fun `cursor label verbs`() {
        assertEquals("Click", WebViewExecutor.cursorVerb("click", ""))
        assertEquals("Type into", WebViewExecutor.cursorVerb("fill", "secret"))
        assertEquals("Press Enter", WebViewExecutor.cursorVerb("press", "Enter"))
        assertEquals("Scroll down", WebViewExecutor.cursorVerb("scroll", ""))
        assertEquals("Scroll down", WebViewExecutor.cursorVerb("scroll", "2 pages"))
        assertEquals("Scroll up", WebViewExecutor.cursorVerb("scroll", "-300"))
        assertEquals("Scroll up", WebViewExecutor.cursorVerb("scroll", "top"))
    }
}
