package com.pocketagents.ui

import com.pocketagents.approvals.AskCopy
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.ui.blocks.Block
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

class BrowserCardPresentationTest {
    private fun card(status: String, extra: String = "") = BrowserBlockMapper.parseDelta(
        """{"taskId":"t","domain":"news.ycombinator.com","url":"https://news.ycombinator.com/item?id=42","title":"Ask HN","status":"$status","mode":"AGENT"$extra}""",
    )!!

    @Test
    fun `each card status has its copy and action`() {
        val active = BrowserCardPresentation.of(card("active"))
        assertEquals("Ask HN", active.title)
        assertEquals("news.ycombinator.com/item?id=42", active.location)
        assertEquals("Agent is browsing", active.status)
        assertEquals(BrowserCardPresentation.Action.WATCH, active.action)

        val needs = BrowserCardPresentation.of(card("needs_you", ""","reason":"login""""))
        assertEquals("Needs you: login", needs.status)
        assertEquals(BrowserCardPresentation.Action.TAKE_OVER, needs.action)

        val owner = BrowserCardPresentation.of(card("owner"))
        assertEquals("You're in control", owner.status)
        assertEquals(BrowserCardPresentation.Action.OPEN, owner.action)

        val closed = BrowserCardPresentation.of(card("closed", ""","pages":3"""))
        assertEquals("Visited news.ycombinator.com · 3 pages", closed.status)
        assertNull(closed.action)

        val waiting = BrowserCardPresentation.of(card("waiting"))
        assertEquals("Waiting for your approval", waiting.status)
        assertNull(waiting.action)
    }

    @Test
    fun `title falls back to the domain and root urls show only the host`() {
        val block = BrowserBlockMapper.parseDelta("""{"taskId":"t","domain":"example.com","url":"https://www.example.com/","status":"active"}""")!!
        val p = BrowserCardPresentation.of(block)
        assertEquals("example.com", p.title)
        assertEquals("example.com", p.location)
    }

    @Test
    fun `upsert keeps the takeover reason while needs_you and the page count`() {
        var blocks: List<Block> = BrowserBlockMapper.upsert(emptyList(), card("needs_you", ""","reason":"login","pages":2"""))
        blocks = BrowserBlockMapper.upsert(blocks, card("needs_you"))
        assertEquals("login", (blocks.single() as Block.Browser).reason)
        blocks = BrowserBlockMapper.upsert(blocks, card("owner"))
        assertNull((blocks.single() as Block.Browser).reason)
        assertEquals(2, (blocks.single() as Block.Browser).pages)
    }
}

class B8ChatStateTest {
    private fun vm(): Pair<ChatViewModel, CopyOnWriteArrayList<ChatUiState>> {
        val vm = ChatViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "t"), "sess-1")
        val states = CopyOnWriteArrayList<ChatUiState>()
        vm.observeState { states.add(it) }
        return vm to states
    }

    private fun delta(type: String, delta: String) = JSONObject().put("sessionId", "sess-1").put("messageId", "m1")
        .put("blockType", type).put("delta", delta).put("done", false)

    @Test
    fun `waiting_owner drives the working line copy`() {
        val (vm, states) = vm()
        vm.handleIncomingFrame("chat.status", JSONObject().put("sessionId", "sess-1").put("status", "waiting_owner"))
        assertEquals("waiting_owner", states.last().chatStatus)
        val line = WorkingLine.from(states.last().chatStatus, false, null)
        assertTrue(line.waitingOwner)
        assertEquals("Waiting for you in the browser", line.text("Scout"))
    }

    @Test
    fun `the final answer keeps the turn's activity and browser card, live and after done`() {
        val (vm, states) = vm()
        vm.onSend("Go")
        vm.handleIncomingFrame("chat.delta", delta("tool_call", """{"callId":"c1","name":"browser_open","status":"done","browser":{"taskId":"k","domain":"hn.com"}}"""))
        vm.handleIncomingFrame("chat.delta", delta("browser", """{"taskId":"k","domain":"hn.com","status":"active","mode":"AGENT"}"""))
        vm.handleIncomingFrame("chat.delta", delta("tool_call", """{"callId":"c2","name":"browser_snapshot","status":"done"}"""))
        vm.handleIncomingFrame("chat.delta", delta("markdown", "## Answer"))
        vm.handleIncomingFrame("chat.delta", delta("browser", """{"taskId":"k","domain":"hn.com","status":"closed","pages":2,"mode":"CLOSED"}"""))
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("messageId", "m1").put("status", "completed"))
        vm.handleIncomingFrame("sessions.listed", JSONObject().put("ok", true).put("sessions", JSONArray()
            .put(JSONObject().put("id", "sess-1").put("agentId", "agent-lead-gen").put("lastMessageAt", 9L))))
        val agent = states.last().messages.last()
        assertEquals("## Answer", agent.text)
        assertEquals(2, agent.toolCalls.size)
        assertEquals("closed", (agent.blocks.single() as Block.Browser).status)
    }

    @Test
    fun `typing dots only while a message has no text, activity or blocks`() {
        assertTrue(showTypingDots(ChatMessage("m", Sender.AGENT, "", "")))
        assertFalse(showTypingDots(ChatMessage("m", Sender.AGENT, "x", "")))
        assertFalse(showTypingDots(ChatMessage("m", Sender.AGENT, "", "", toolCalls = listOf(ToolCall("web_search", ToolStatus.RUNNING)))))
    }

    @Test
    fun `approval request carries agentName and prompt`() {
        val (vm, states) = vm()
        vm.handleIncomingFrame("approval.request", JSONObject().put("approvalId", "a1").put("kind", "browser_task")
            .put("toolName", "browser_task").put("summary", "Research Scout wants to browse news.ycombinator.com")
            .put("prompt", "Find the top 3 stories").put("agentName", "Research Scout")
            .put("payload", JSONObject().put("durationMin", 15)))
        val req = states.last().pendingApprovals.single()
        assertEquals("Research Scout", req.agentName)
        val copy = AskCopy.describe(req.kind, req.toolName, req.summary, req.payload, req.agentName, req.prompt)
        assertEquals("Research Scout wants to browse news.ycombinator.com", copy.title)
        assertEquals("Find the top 3 stories", copy.detail)
        assertEquals("15 min", copy.chip)
    }
}

class AskCopyTest {
    @Test
    fun `browser task copy is human and hides raw kinds`() {
        val payload = JSONObject().put("goal", "Top stories").put("domains", JSONArray().put("news.ycombinator.com")).put("durationMin", 15)
        val legacy = AskCopy.describe("browser_task", "browser_task", "Agent wants to use the browser: Top stories · news.ycombinator.com · 15 min", payload, "Research Scout")
        assertEquals("Research Scout wants to browse news.ycombinator.com", legacy.title)
        assertEquals("Top stories", legacy.detail)
        assertEquals("15 min", legacy.chip)
        assertNull(AskCopy.kindLabel("browser_task", "browser_task"))
        assertNull(AskCopy.kindLabel("browser_scope", "browser_navigate"))
        assertEquals("send email", AskCopy.kindLabel("tool_call", "send_email"))

        val (title, text) = AskCopy.notification("browser_task", "browser_task", "", payload, "Research Scout")
        assertEquals("Let Research Scout browse news.ycombinator.com?", title)
        assertEquals("Top stories · 15 min", text)
    }

    @Test
    fun `scope and commit asks name the site or element`() {
        assertEquals("Scout wants to go to x.com",
            AskCopy.describe("browser_scope", "browser_navigate", "", JSONObject().put("domain", "x.com"), "Scout").title)
        assertEquals("Scout wants to click “Log in”",
            AskCopy.describe("browser_commit", "browser_act", "", JSONObject().put("kind", "click").put("elementName", "Log in"), "Scout").title)
        assertEquals("Your agent wants to browse the web", AskCopy.describe("browser_task", null, "", null, null).title)
        assertEquals("Approve send email?", AskCopy.notification("tool_call", "send_email", "Send it", null, null).first)
    }
}
