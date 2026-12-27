package com.pocketagents.ui

import com.pocketagents.bridge.BridgeClient
import com.pocketagents.ui.blocks.Block
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Replays `chat.history` payloads in the exact row shape the runtime persists for a
 * browsing turn (bridge `insertTurnMessage`: assistant round rows with `tool_call`
 * blocks, tool rows whose content is the raw result body and whose `tool_result`
 * preview is a truncated JSON slice, and the final answer row carrying the turn's
 * browser cards). History must render like the live turn (§6.4.2).
 */
class ChatHistoryReplayTest {
    private fun viewModel(): Pair<ChatViewModel, CopyOnWriteArrayList<ChatUiState>> {
        val vm = ChatViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "t"), "sess-1")
        val states = CopyOnWriteArrayList<ChatUiState>()
        vm.observeState { states.add(it) }
        return vm to states
    }

    private var ts = 0L

    private fun user(id: String, text: String) = row(id, "user", text, "[]")

    private fun round(id: String, callId: String, tool: String, args: String, prose: String = "") = row(id, "assistant", prose,
        JSONArray().put(JSONObject().put("type", "tool_call").put("callId", callId).put("name", tool).put("arguments", args)).toString())

    private fun tool(id: String, callId: String, tool: String, content: String, ok: Boolean = true) = row(id, "tool", content,
        JSONArray().put(JSONObject().put("type", "tool_result").put("callId", callId).put("toolName", tool).put("ok", ok)
            .put("durationMs", 420).put("preview", content.take(60))).toString())

    private fun answer(id: String, text: String, vararg cards: JSONObject) = row(id, "assistant", text,
        JSONArray().apply { cards.forEach { put(JSONObject(it.toString()).put("type", "browser")) } }.toString())

    private fun card(taskId: String, status: String, title: String, url: String, pages: Int) = JSONObject()
        .put("taskId", taskId).put("domain", "news.ycombinator.com").put("url", url).put("title", title)
        .put("status", status).put("mode", if (status == "closed") "CLOSED" else "AGENT").put("pages", pages)

    private fun row(id: String, role: String, content: String, blocks: String) = JSONObject()
        .put("id", id).put("role", role).put("content", content).put("blocksJson", blocks).put("ts", ++ts)

    private fun history(vararg rows: JSONObject) = JSONObject().put("sessionId", "sess-1").put("messages", JSONArray().apply { rows.forEach { put(it) } })

    private fun delta(blockType: String?, delta: String, messageId: String) = JSONObject()
        .put("sessionId", "sess-1").put("messageId", messageId).put("delta", delta).put("done", false)
        .apply { if (blockType != null) put("blockType", blockType) }

    /** The Hacker News run from the device: search, open, read, click, search again, read, answer. */
    private fun hackerNewsTurn() = arrayOf(
        user("u1", "Go to Hacker News, find the top 3 stories and summarize the top comment of #1."),
        round("a1", "c1", "web_search", """{"query":"hacker news top stories"}"""),
        tool("t1", "c1", "web_search", """{"ok":true,"entries":[{"title":"Hacker News","url":"https://news.ycombinator.com"},{"title":"HN front","url":"https://news.ycombinator.com/front"}]}"""),
        round("a2", "c2", "browser_open", """{"domains":["news.ycombinator.com"],"goal":"Find the top 3 stories"}""", prose = "Opening Hacker News."),
        tool("t2", "c2", "browser_open", """{"ok":true,"taskId":"task-1","status":"active","url":"https://news.ycombinator.com/"}"""),
        round("a3", "c3", "browser_snapshot", """{"taskId":"task-1"}"""),
        tool("t3", "c3", "browser_snapshot", "ok: true · taskId: task-1\nTitle: Hacker News\n[e12] link \"314 comments\""),
        round("a4", "c4", "browser_act", """{"taskId":"task-1","ref":"e12","kind":"click"}"""),
        tool("t4", "c4", "browser_act", "ok: true · taskId: task-1\nTitle changed: Show HN | Hacker News"),
        round("a5", "c5", "web_search", """{"query":"show hn context"}"""),
        tool("t5", "c5", "web_search", """{"ok":true,"entries":[{"title":"x"}]}"""),
        round("a6", "c6", "browser_snapshot", """{"taskId":"task-1"}"""),
        tool("t6", "c6", "browser_snapshot", "ok: true · taskId: task-1\nTitle: Show HN | Hacker News\n..."),
        round("a7", "c7", "browser_close", """{"taskId":"task-1"}"""),
        tool("t7", "c7", "browser_close", """{"ok":true,"taskId":"task-1","status":"closed"}"""),
        answer("a8", "## Top 3 stories\n1. Show HN — 512 points", card("task-1", "closed", "Show HN | Hacker News", "https://news.ycombinator.com/item?id=1", 2)),
    )

    @Test
    fun `a browsing turn rebuilds as one message with one group, one card and the answer`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.history", history(*hackerNewsTurn()))
        val messages = states.last().messages
        assertEquals(listOf(Sender.USER, Sender.AGENT), messages.map { it.sender })
        val agent = messages[1]
        assertTrue(agent.text.endsWith("## Top 3 stories\n1. Show HN — 512 points"))
        assertEquals(7, agent.toolCalls.size)

        val items = ActivityGrouping.group(agent.toolCalls)
        assertEquals(3, items.size)
        assertEquals("Searched the web", ActivitySentences.sentence((items[0] as ActivityItem.Single).call))
        val group = items[1] as ActivityItem.BrowsingGroup
        assertEquals("Browsed news.ycombinator.com", group.sentence)
        assertEquals("5 steps", group.stepsLabel)
        assertEquals(
            listOf("Opened news.ycombinator.com", "Read Hacker News", "Clicked an element", "Read Show HN | Hacker News", "Closed the browser"),
            group.steps.map(ActivitySentences::sentence),
        )
        assertEquals("Searched the web", ActivitySentences.sentence((items[2] as ActivityItem.Single).call))

        // No row subtitle is a raw payload.
        agent.toolCalls.forEach { call ->
            val trailing = ActivitySentences.trailing(call).orEmpty()
            assertFalse("raw trailing for ${call.name}: $trailing", trailing.startsWith("{") || trailing.startsWith("[") || trailing.startsWith("ok:"))
        }
        assertEquals("2 results", ActivitySentences.trailing(agent.toolCalls[0]))

        val card = agent.blocks.filterIsInstance<Block.Browser>().single()
        assertEquals("task-1", card.taskId)
        assertEquals("closed", card.status)
        assertEquals("Show HN | Hacker News", card.title)
    }

    @Test
    fun `history matches what the live stream showed for the same turn`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.history", history(hackerNewsTurn()[0]))
        val live = "live-1"
        listOf(
            """{"callId":"c1","name":"web_search","status":"done","durationMs":420,"arguments":{"query":"q"},"result":"{\"ok\":true,\"entries\":[{\"title\":\"a\"},{\"tit","detail":"{\"ok\":true,\"entries\":[{\"title\":\"a\"},{\"title\":\"b\"}]}"}""",
            """{"callId":"c2","name":"browser_open","status":"done","durationMs":420,"arguments":{"domains":["news.ycombinator.com"]},"result":"{\"ok\":true,\"taskId\":\"task-1\"}","browser":{"taskId":"task-1","domain":"news.ycombinator.com"}}""",
            """{"callId":"c3","name":"browser_snapshot","status":"done","durationMs":420,"arguments":{"taskId":"task-1"},"result":"{\"ok\":true,\"text\":\"Title: Hacker News","detail":"ok: true · taskId: task-1\nTitle: Hacker News","browser":{"taskId":"task-1","domain":"news.ycombinator.com","title":"Hacker News"}}""",
        ).forEach { vm.handleIncomingFrame("chat.delta", delta("tool_call", it, live)) }
        vm.handleIncomingFrame("chat.delta", delta("browser", card("task-1", "closed", "Hacker News", "https://news.ycombinator.com/", 1).toString(), live))
        vm.handleIncomingFrame("chat.delta", delta(null, "## Top 3 stories", live))
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("messageId", live).put("status", "completed"))
        val liveAgent = states.last().messages.last()

        val (replay, replayStates) = viewModel()
        replay.handleIncomingFrame("chat.history", history(
            user("u1", "Go"),
            round("a1", "c1", "web_search", """{"query":"q"}"""),
            tool("t1", "c1", "web_search", """{"ok":true,"entries":[{"title":"a"},{"title":"b"}]}"""),
            round("a2", "c2", "browser_open", """{"domains":["news.ycombinator.com"]}"""),
            tool("t2", "c2", "browser_open", """{"ok":true,"taskId":"task-1"}"""),
            round("a3", "c3", "browser_snapshot", """{"taskId":"task-1"}"""),
            tool("t3", "c3", "browser_snapshot", "ok: true · taskId: task-1\nTitle: Hacker News"),
            answer("a4", "## Top 3 stories", card("task-1", "closed", "Hacker News", "https://news.ycombinator.com/", 1)),
        ))
        val historyAgent = replayStates.last().messages.last()

        fun view(message: ChatMessage) = ActivityGrouping.group(message.toolCalls).map { item ->
            when (item) {
                is ActivityItem.Single -> ActivitySentences.sentence(item.call)
                is ActivityItem.BrowsingGroup -> "${item.sentence} · ${item.stepsLabel}"
            }
        }
        assertEquals(listOf("Searched the web", "Browsed news.ycombinator.com · 2 steps"), view(liveAgent))
        assertEquals(view(liveAgent), view(historyAgent))
        assertEquals(liveAgent.text, historyAgent.text)
        fun cards(message: ChatMessage) = message.blocks.filterIsInstance<Block.Browser>()
            .map { listOf(it.id, it.taskId, it.domain, it.status, it.url, it.pages) to BrowserCardPresentation.of(it) }
        assertEquals(cards(liveAgent), cards(historyAgent))
        assertEquals(liveAgent.toolCalls.map(ActivitySentences::trailing), historyAgent.toolCalls.map(ActivitySentences::trailing))
    }

    @Test
    fun `a paused turn and its continuation keep one card per task in its latest state`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.history", history(
            user("u1", "Log in and read the secure area"),
            round("a1", "c1", "browser_open", """{"domains":["news.ycombinator.com"]}"""),
            tool("t1", "c1", "browser_open", """{"ok":true,"taskId":"task-1"}"""),
            round("a2", "c2", "browser_request_takeover", """{"taskId":"task-1","reason":"login"}"""),
            tool("t2", "c2", "browser_request_takeover", """{"ok":true,"taskId":"task-1","status":"waiting_owner"}"""),
            answer("a3", "Paused: waiting for you to log in.", card("task-1", "owner", "Login", "https://news.ycombinator.com/login", 1)),
            // Continue: no user row; the next turn's rounds and its final card follow.
            round("a4", "c3", "browser_snapshot", """{"taskId":"task-1"}"""),
            tool("t3", "c3", "browser_snapshot", "ok: true · taskId: task-1\nTitle: Secure area"),
            answer("a5", "You are logged in.", card("task-1", "closed", "Secure area", "https://news.ycombinator.com/secure", 2)),
        ))
        val messages = states.last().messages
        assertEquals(2, messages.size)
        val agent = messages[1]
        val card = agent.blocks.filterIsInstance<Block.Browser>().single()
        assertEquals("closed", card.status)
        assertEquals("Secure area", card.title)
        assertEquals(2, card.pages)
        val group = ActivityGrouping.group(agent.toolCalls).single() as ActivityItem.BrowsingGroup
        assertEquals("Browsed news.ycombinator.com", group.sentence)
        assertEquals("3 steps", group.stepsLabel)
    }

    @Test
    fun `a reconnect mid-turn continues the rebuilt message instead of splitting the turn`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.history", history(
            user("u1", "Go to HN"),
            round("a1", "c1", "browser_open", """{"domains":["news.ycombinator.com"]}"""),
            tool("t1", "c1", "browser_open", """{"ok":true,"taskId":"task-1"}"""),
        ))
        val live = "live-assistant"
        vm.handleIncomingFrame("chat.delta", delta("tool_call",
            """{"callId":"c2","name":"browser_snapshot","status":"running","browser":{"taskId":"task-1","domain":"news.ycombinator.com"}}""", live))
        vm.handleIncomingFrame("chat.delta", delta("browser", card("task-1", "active", "Hacker News", "https://news.ycombinator.com/", 1).toString(), live))
        vm.handleIncomingFrame("chat.delta", delta(null, "Top stories", live))
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("messageId", live).put("status", "paused").put("stopReason", "stuck"))

        val messages = states.last().messages
        assertEquals(2, messages.size)
        val agent = messages[1]
        assertEquals("a1", agent.id)
        assertEquals(listOf("c1", "c2"), agent.toolCalls.map { it.callId })
        assertEquals("Top stories", agent.text)
        assertEquals(1, agent.blocks.size)
        assertEquals("a1", states.last().pausedTurn?.messageId)
    }

    @Test
    fun `a new owner turn after a rebuilt history gets its own message`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.history", history(*hackerNewsTurn()))
        vm.onSend("And the second story?")
        vm.handleIncomingFrame("chat.delta", delta(null, "The second story is…", "live-2"))
        val messages = states.last().messages
        assertEquals(listOf(Sender.USER, Sender.AGENT, Sender.USER, Sender.AGENT), messages.map { it.sender })
        assertEquals("live-2", messages.last().id)
        assertTrue(messages.last().toolCalls.isEmpty())
    }

    @Test
    fun `an empty newer session never hides the real conversation`() {
        val (vm, states) = viewModel()
        val agentId = vm.selectedAgentId
        val sessions = JSONArray()
            .put(JSONObject().put("id", "empty").put("agentId", agentId).put("startedAt", 900L).put("lastMessageAt", 900L).put("lastMessage", ""))
            .put(JSONObject().put("id", "real").put("agentId", agentId).put("startedAt", 100L).put("lastMessageAt", 500L).put("lastMessage", "Top 3 stories"))
        vm.handleIncomingFrame("sessions.listed", JSONObject().put("ok", true).put("sessions", sessions))
        assertEquals("real", states.last().sessionId)
        val preview = ChatViewModel.latestConversation(states.last().sessions.filter { it.agentId == agentId })
        assertEquals("Top 3 stories", preview?.lastMessage)
        // Only empty sessions: still pick the newest.
        assertEquals("b", ChatViewModel.latestConversation(listOf(
            SessionItem("a", agentId, "", 1, 1), SessionItem("b", agentId, "", 2, 2),
        ))?.id)
    }

    @Test fun attachedFilesOfAUserMessageBecomeChips() {
        val (vm, _) = viewModel()
        val blocks = """[{"type":"file","id":"f1","name":"hello.txt","path":"hello.txt","sizeBytes":12,"source":"project"}]"""
        vm.handleIncomingFrame("chat.history", history(row("u1", "user", "", blocks), row("a1", "assistant", "It says hello.", "[]")))
        val user = vm.uiState.messages.first()
        val chip = user.blocks.single() as Block.FileChip
        assertEquals("hello.txt", chip.name)
        assertEquals("hello.txt", chip.path)
        assertEquals("project", chip.source)
        assertTrue(vm.uiState.messages.last().blocks.isEmpty())
    }

    @Test fun sendingFilesShowsThemOnTheMessageAtOnce() {
        val (vm, _) = viewModel()
        val files = listOf(com.pocketagents.ui.attach.ComposerAttachment("1", "a.kt", "src/a.kt", 5,
            com.pocketagents.ui.attach.AttachKind.CODE, com.pocketagents.ui.attach.AttachSource.PROJECT))
        assertFalse("nothing to send", vm.onSend("  ", "agent-a"))
        assertTrue(vm.onSend("", "agent-a", files))
        val sent = vm.uiState.messages.last()
        assertEquals("", sent.text)
        assertEquals("src/a.kt", (sent.blocks.single() as Block.FileChip).path)
        assertFalse("one turn at a time", vm.onSend("again", "agent-a", files))
    }

    @Test
    fun `history of a chat the runtime is still working on waits for the turn and offers no retry`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.history", history(user("u1", "Write the report.")).put("active", true))
        assertTrue(states.last().isAwaitingResponse)
        assertFalse(states.last().canRetry)
        assertEquals(null, states.last().responseError)
        vm.handleIncomingFrame("chat.delta", delta("markdown", "Here it is.", "m1"))
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("messageId", "m1").put("status", "completed"))
        assertFalse(states.last().isAwaitingResponse)
        assertEquals("Here it is.", states.last().messages.last().text)
    }

    @Test
    fun `history without the active flag does not start waiting`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.history", history(user("u1", "Hi")))
        assertFalse(states.last().isAwaitingResponse)
    }
}
