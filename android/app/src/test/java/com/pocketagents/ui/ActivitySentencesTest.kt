package com.pocketagents.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ActivitySentencesTest {
    private fun call(
        name: String,
        args: String? = null,
        status: ToolStatus = ToolStatus.DONE,
        result: String? = null,
        detail: String? = null,
        browser: BrowserRef? = null,
        id: String? = null,
    ) = ToolCall(name = name, status = status, result = result, detail = detail, argumentsText = args, browser = browser, callId = id)

    private fun sentence(c: ToolCall) = ActivitySentences.sentence(c)

    @Test
    fun `browser open uses the browser ref domain then the url host`() {
        assertEquals("Opened news.ycombinator.com",
            sentence(call("browser_open", browser = BrowserRef("t1", "news.ycombinator.com"))))
        assertEquals("Opened example.com",
            sentence(call("browser_open", args = """{"goal":"x","url":"https://www.example.com/a"}""")))
        assertEquals("Opening example.com",
            sentence(call("browser_open", args = """{"url":"https://example.com"}""", status = ToolStatus.RUNNING)))
        assertEquals("Opened the browser", sentence(call("browser_open")))
    }

    @Test
    fun `failed steps read as failures, not successes`() {
        assertEquals("Couldn't open the browser", sentence(call("browser_open", status = ToolStatus.ERROR)))
        assertEquals("Couldn't open example.com",
            sentence(call("browser_open", args = """{"url":"https://example.com"}""", status = ToolStatus.ERROR)))
        assertEquals("Couldn't search the web", sentence(call("web_search", status = ToolStatus.ERROR)))
        assertEquals("Couldn't wait for the page", sentence(call("browser_wait", status = ToolStatus.ERROR)))
        assertEquals("Couldn't check the repository status", sentence(call("git_status", status = ToolStatus.ERROR)))
    }

    @Test
    fun `snapshot reads the title, else the result title line, else the domain`() {
        assertEquals("Read Hacker News", sentence(call("browser_snapshot", browser = BrowserRef("t", "news.ycombinator.com", title = "Hacker News"))))
        assertEquals("Read Top stories", sentence(call("browser_snapshot", detail = "Navigated\nTitle: Top stories\nmore")))
        assertEquals("Read hn.com", sentence(call("browser_snapshot", browser = BrowserRef("t", "hn.com"))))
        assertEquals("Read the page", sentence(call("browser_snapshot")))
        assertEquals("Read Changelog archive", sentence(call("browser_snapshot", detail = "Page: Changelog archive — https://example.com/log\nState: page fits the screen")))
    }

    @Test
    fun `find names what was searched for`() {
        assertEquals("Searched the page for “webhook”", sentence(call("browser_find", args = """{"taskId":"t","query":"webhook"}""")))
        assertEquals("Searching the page", sentence(call("browser_find", status = ToolStatus.RUNNING)))
    }

    @Test
    fun `act names the element from the result text and handles fill`() {
        val detail = """Clicked [e12] "More comments".
Result: page changed (+2 −0 ~0) — + added, ~ changed, - removed, * new ref
+ *[e13] button "Reply""""
        assertEquals("Clicked “More comments”",
            sentence(call("browser_act", args = """{"taskId":"t","ref":"e12","kind":"click"}""", detail = detail)))
        assertEquals("Typed into “Search”",
            sentence(call("browser_act", args = """{"taskId":"t","ref":"e3","kind":"fill","value":"pods","name":"Search"}""")))
        assertEquals("Clicking an element",
            sentence(call("browser_act", args = """{"ref":"e99","kind":"click"}""", status = ToolStatus.RUNNING)))
        assertEquals("Typed into a field", sentence(call("browser_act", args = """{"ref":"e1","kind":"fill"}""")))
        assertEquals("Scrolled the page", sentence(call("browser_act", args = """{"ref":"e1","kind":"scroll"}""")))
    }

    @Test
    fun `navigate shows the path, wait close and search have fixed sentences`() {
        assertEquals("Went to /item?id=42",
            sentence(call("browser_navigate", args = """{"taskId":"t","url":"https://news.ycombinator.com/item?id=42"}""")))
        assertEquals("Went to example.com", sentence(call("browser_navigate", args = """{"url":"https://example.com/"}""")))
        assertEquals("Went back", sentence(call("browser_navigate", args = """{"back":true}""")))
        assertEquals("Waited for the page", sentence(call("browser_wait")))
        assertEquals("Closed the browser", sentence(call("browser_close")))
        assertEquals("Searched the web", sentence(call("web_search")))
        assertEquals("Searching the web", sentence(call("web_search", status = ToolStatus.RUNNING)))
    }

    @Test
    fun `unknown tools fall back to Used tool and malformed arguments are tolerated`() {
        assertEquals("Used some tool", sentence(call("some_tool")))
        assertEquals("Checked the repository status", sentence(call("git_status")))
        assertEquals("Used notes export", sentence(call("server.notes_export")))
        assertEquals("Searched memory", sentence(call("server.memory_search")))
        assertEquals("Saving to memory", sentence(call("memory_save", status = ToolStatus.RUNNING)))
        assertEquals("Clicked an element", sentence(call("browser_act", args = "{not json")))
    }

    @Test
    fun `trailing prefers result, then duration, and marks failures`() {
        assertEquals("18 results", ActivitySentences.trailing(ToolCall("web_search", ToolStatus.DONE, duration = "1.2s", result = "18 results")))
        assertEquals("1.2s", ActivitySentences.trailing(ToolCall("web_search", ToolStatus.DONE, duration = "1.2s")))
        assertEquals("Failed", ActivitySentences.trailing(ToolCall("web_search", ToolStatus.ERROR)))
    }

    @Test
    fun `browser steps of one site collapse into one group, other tools stay rows`() {
        val calls = listOf(
            call("web_search", id = "a"),
            call("browser_open", args = """{"url":"https://news.ycombinator.com"}""", id = "b"),
            call("browser_snapshot", id = "c"),
            call("browser_act", args = """{"ref":"e1","kind":"click"}""", id = "d"),
            call("web_search", id = "e"),
            call("browser_close", id = "f"),
        )
        val items = ActivityGrouping.group(calls)
        // A search between steps no longer splits the site's group (§6.4.2).
        assertEquals(3, items.size)
        assertTrue(items[0] is ActivityItem.Single)
        val group = items[1] as ActivityItem.BrowsingGroup
        assertEquals("news.ycombinator.com", group.domain)
        assertEquals(listOf("b", "c", "d", "f"), group.steps.map { it.callId })
        assertEquals("Browsed news.ycombinator.com", group.sentence)
        assertEquals("4 steps", group.stepsLabel)
        assertEquals("e", (items[2] as ActivityItem.Single).call.callId)
        assertEquals(items.map { it.key }.toSet().size, items.size)
    }

    @Test
    fun `different sites get their own groups and a lone step stays a row`() {
        val items = ActivityGrouping.group(listOf(
            call("browser_open", browser = BrowserRef("t1", "hn.com"), id = "1"),
            call("browser_snapshot", args = """{"taskId":"t1"}""", id = "2"),
            call("browser_open", browser = BrowserRef("t2", "example.com"), id = "3"),
            call("browser_snapshot", args = """{"taskId":"t1"}""", id = "4"),
        ))
        assertEquals(2, items.size)
        val hn = items[0] as ActivityItem.BrowsingGroup
        assertEquals(listOf("1", "2", "4"), hn.steps.map { it.callId })
        assertEquals("3", (items[1] as ActivityItem.Single).call.callId)
    }

    @Test
    fun `trailing never shows raw json or result headers`() {
        val truncated = """{"ok":true,"entries":[{"title":"a"},{"tit"""
        assertEquals("2 results", ActivitySentences.trailing(call("web_search", result = truncated,
            detail = """{"ok":true,"entries":[{"title":"a"},{"title":"b"}]}""").copy(duration = "1.2s")))
        assertEquals("1.2s", ActivitySentences.trailing(call("browser_open",
            result = """{"ok":true,"taskId":"k","status":"active"}""").copy(duration = "1.2s")))
        assertNull(ActivitySentences.trailing(call("browser_snapshot", result = "ok: true · taskId: k\nTitle: HN")))
        assertEquals("Takeover active", ActivitySentences.trailing(call("browser_act", status = ToolStatus.ERROR,
            result = """{"ok":false,"error":"TAKEOVER_ACTIVE"}""")))
        assertEquals("Failed", ActivitySentences.trailing(call("browser_act", status = ToolStatus.ERROR, result = """{"ok":false""")))
        assertEquals("Approval denied", ActivitySentences.trailing(call("browser_open", status = ToolStatus.ERROR, result = "APPROVAL_DENIED")))
        assertEquals("18 results", ActivitySentences.trailing(call("web_search", result = "18 RESULTS")))
    }

    @Test
    fun `task id comes from the ref, arguments or recorded result`() {
        assertEquals("a", ActivitySentences.taskIdOf(call("browser_close", browser = BrowserRef("a", "x.com"))))
        assertEquals("b", ActivitySentences.taskIdOf(call("browser_close", args = """{"taskId":"b"}""")))
        assertEquals("c", ActivitySentences.taskIdOf(call("browser_open", detail = """{"ok":true,"taskId":"c"}""")))
        assertEquals("d-1", ActivitySentences.taskIdOf(call("browser_snapshot", detail = "ok: true · taskId: d-1\nTitle: X")))
        assertNull(ActivitySentences.taskIdOf(call("browser_snapshot")))
    }

    @Test
    fun `a running browsing group reads in the present`() {
        val group = ActivityGrouping.group(listOf(
            call("browser_open", browser = BrowserRef("t", "hn.com"), id = "1"),
            call("browser_snapshot", status = ToolStatus.RUNNING, id = "2"),
        )).single() as ActivityItem.BrowsingGroup
        assertTrue(group.running)
        assertEquals("Browsing hn.com", group.sentence)
    }

    @Test
    fun `working line leaves the running step to the activity card, keeps step count and approval wait`() {
        val message = ChatMessage("m", Sender.AGENT, "", "", toolCalls = listOf(
            call("browser_open", browser = BrowserRef("t", "hn.com"), id = "1"),
            call("browser_snapshot", status = ToolStatus.RUNNING, browser = BrowserRef("t", "hn.com", title = "Hacker News"), id = "2"),
        ))
        val line = WorkingLine.from("tool_running", false, message)
        assertFalse(line.waitingApproval)
        assertEquals("Reading Hacker News", line.step) // shown in the turn's activity card
        assertEquals("Scout is working", line.text("Scout"))
        assertEquals("2 steps", line.stepsLabel)

        val waiting = WorkingLine.from("waiting_approval", false, message)
        assertEquals("Waiting for your approval", waiting.text("Scout"))

        val idle = WorkingLine.from(null, false, null)
        assertEquals("Scout is working", idle.text("Scout"))
        assertNull(idle.stepsLabel)
    }

    @Test
    fun `turn summary folds repeated tools into one short line`() {
        val calls = listOf(
            call("git_read_file", id = "1"), call("git_read_file", id = "2"), call("git_read_file", id = "3"),
            call("web_search", id = "4"),
            call("browser_open", browser = BrowserRef("t", "hn.com"), id = "5"), call("browser_snapshot", browser = BrowserRef("t", "hn.com"), id = "6"),
        )
        assertEquals("Read 3 files, searched the web +1 more", TurnSummary.of(calls))
        assertEquals("Searched the web", TurnSummary.of(listOf(call("web_search", id = "1"))))
    }
}
