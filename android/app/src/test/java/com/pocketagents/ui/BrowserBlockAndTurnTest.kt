package com.pocketagents.ui

import com.pocketagents.bridge.BridgeClient
import com.pocketagents.ui.blocks.Block
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

class BrowserBlockMapperTest {
    @Test
    fun `parses a browser delta and upserts by task id keeping known fields`() {
        val waiting = BrowserBlockMapper.parseDelta("""{"taskId":"t1","domain":"hn.com","url":null,"title":null,"status":"waiting","mode":"agent"}""")!!
        assertEquals("waiting", waiting.status)
        assertNull(waiting.title)
        var blocks: List<Block> = BrowserBlockMapper.upsert(emptyList(), waiting)
        val active = BrowserBlockMapper.parseDelta("""{"taskId":"t1","domain":"hn.com","url":"https://hn.com/","title":"Hacker News","status":"active","mode":"agent"}""")!!
        blocks = BrowserBlockMapper.upsert(blocks, active)
        val closed = BrowserBlockMapper.parseDelta("""{"taskId":"t1","domain":"","status":"closed","mode":"agent"}""")!!
        blocks = BrowserBlockMapper.upsert(blocks, closed)
        assertEquals(1, blocks.size)
        val card = blocks.single() as Block.Browser
        assertEquals("closed", card.status)
        assertEquals("Hacker News", card.title)
        assertEquals("hn.com", card.domain)
        assertEquals("https://hn.com/", card.url)

        blocks = BrowserBlockMapper.upsert(blocks, BrowserBlockMapper.parseDelta("""{"taskId":"t2","domain":"x.com","status":"active"}""")!!)
        assertEquals(2, blocks.size)
    }

    @Test
    fun `rejects malformed payloads and reads browser entries from blocks json`() {
        assertNull(BrowserBlockMapper.parseDelta("{bad"))
        assertNull(BrowserBlockMapper.parseDelta("""{"domain":"x.com"}"""))
        val cards = BrowserBlockMapper.fromBlocksJson(
            """[{"type":"tool_call","callId":"c"},{"type":"browser","taskId":"t9","domain":"hn.com","title":"HN","status":"active","mode":"human"}]""",
        )
        assertEquals(1, cards.size)
        assertEquals("human", cards.single().mode)
        assertTrue(BrowserBlockMapper.fromBlocksJson("not json").isEmpty())
    }
}

class ChatBrowserAndPausedTurnTest {
    private fun viewModel(): Pair<ChatViewModel, CopyOnWriteArrayList<ChatUiState>> {
        val vm = ChatViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "t"), "sess-1")
        val states = CopyOnWriteArrayList<ChatUiState>()
        vm.observeState { states.add(it) }
        return vm to states
    }

    private fun delta(blockType: String, delta: String, messageId: String = "m1") = JSONObject()
        .put("sessionId", "sess-1").put("messageId", messageId).put("blockType", blockType).put("delta", delta).put("done", false)

    @Test
    fun `browser delta creates then updates one card in the turn message, never prose`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.delta", delta("tool_call",
            """{"callId":"c1","name":"browser_open","status":"running","arguments":"{\"url\":\"https://hn.com\"}","browser":{"taskId":"t1","domain":"hn.com"}}"""))
        vm.handleIncomingFrame("chat.delta", delta("browser", """{"taskId":"t1","domain":"hn.com","status":"waiting","mode":"agent"}"""))
        vm.handleIncomingFrame("chat.delta", delta("browser", """{"taskId":"t1","domain":"hn.com","title":"Hacker News","status":"active","mode":"agent"}"""))
        val message = states.last().messages.single()
        assertEquals("", message.text)
        val card = message.blocks.single() as Block.Browser
        assertEquals("active", card.status)
        assertEquals("Hacker News", card.title)
        assertEquals("t1", message.toolCalls.single().browser?.taskId)
        assertEquals("Opening hn.com", ActivitySentences.sentence(message.toolCalls.single()))
    }

    @Test
    fun `history restores browser card, call arguments and folds tool rounds into one message`() {
        val (vm, states) = viewModel()
        val rows = JSONArray()
            .put(JSONObject().put("id", "u1").put("role", "user").put("content", "Go to HN").put("blocksJson", "[]").put("ts", 1L))
            .put(JSONObject().put("id", "a1").put("role", "assistant").put("content", "")
                .put("blocksJson", """[{"type":"tool_call","callId":"c1","name":"browser_open","arguments":"{\"url\":\"https://news.ycombinator.com\"}"}]""").put("ts", 2L))
            .put(JSONObject().put("id", "t1").put("role", "tool").put("content", "Approved")
                .put("blocksJson", """[{"type":"tool_result","callId":"c1","toolName":"browser_open","ok":true,"durationMs":10,"preview":"ok"}]""").put("ts", 3L))
            .put(JSONObject().put("id", "a2").put("role", "assistant").put("content", "")
                .put("blocksJson", """[{"type":"tool_call","callId":"c2","name":"browser_snapshot","arguments":"{\"taskId\":\"k\"}"}]""").put("ts", 4L))
            .put(JSONObject().put("id", "t2").put("role", "tool").put("content", "Title: Hacker News")
                .put("blocksJson", """[{"type":"tool_result","callId":"c2","toolName":"browser_snapshot","ok":true,"durationMs":10}]""").put("ts", 5L))
            .put(JSONObject().put("id", "a3").put("role", "assistant").put("content", "## Top stories")
                .put("blocksJson", """[{"type":"browser","taskId":"k","domain":"news.ycombinator.com","title":"Hacker News","status":"closed","mode":"agent"}]""").put("ts", 6L))
        vm.handleIncomingFrame("chat.history", JSONObject().put("sessionId", "sess-1").put("messages", rows))
        val messages = states.last().messages
        assertEquals(2, messages.size)
        val agent = messages[1]
        assertEquals("a1", agent.id)
        assertEquals("## Top stories", agent.text)
        assertEquals(listOf("browser_open", "browser_snapshot"), agent.toolCalls.map { it.name })
        assertEquals("Opened news.ycombinator.com", ActivitySentences.sentence(agent.toolCalls[0]))
        assertEquals("Read Hacker News", ActivitySentences.sentence(agent.toolCalls[1]))
        val card = agent.blocks.single() as Block.Browser
        assertEquals("closed", card.status)
        val group = ActivityGrouping.group(agent.toolCalls).single() as ActivityItem.BrowsingGroup
        assertEquals("Browsed news.ycombinator.com", group.sentence)
    }

    @Test
    fun `history keeps separate turns separate`() {
        val (vm, states) = viewModel()
        val rows = JSONArray()
            .put(JSONObject().put("id", "a1").put("role", "assistant").put("content", "First").put("blocksJson", "[]").put("ts", 1L))
            .put(JSONObject().put("id", "a2").put("role", "assistant").put("content", "Second").put("blocksJson", "[]").put("ts", 2L))
        vm.handleIncomingFrame("chat.history", JSONObject().put("sessionId", "sess-1").put("messages", rows))
        assertEquals(2, states.last().messages.size)
    }

    @Test
    fun `paused chat done shows the footer state, completed does not, and stop here dismisses`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("messageId", "m1")
            .put("status", "paused").put("stopReason", "stuck"))
        val paused = states.last().pausedTurn
        assertNotNull(paused)
        assertEquals("m1", paused!!.messageId)
        assertEquals("Paused — It was repeating the same step", paused.copy)
        assertNull(states.last().responseError)
        assertFalse(states.last().isAwaitingResponse)

        vm.dismissPausedTurn()
        assertNull(states.last().pausedTurn)

        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("status", "completed"))
        assertNull(states.last().pausedTurn)
    }

    @Test
    fun `paused frames for another session are ignored and a new send clears the footer`() {
        val (vm, states) = viewModel()
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "other").put("status", "paused").put("stopReason", "budget"))
        assertNull(states.last().pausedTurn)
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("status", "paused").put("stopReason", "budget"))
        assertNotNull(states.last().pausedTurn)
        vm.onSend("next")
        assertNull(states.last().pausedTurn)
    }
}

class TurnControlTest {
    @Test
    fun `paused turn parses reasons with owner copy`() {
        fun copyFor(reason: String) = PausedTurn.fromDone(JSONObject().put("status", "paused").put("stopReason", reason))!!.copy
        assertEquals("Paused — It was repeating the same step", copyFor("stuck"))
        assertEquals("Paused — Several steps failed in a row", copyFor("failing"))
        assertEquals("Paused — It reached this turn's token budget", copyFor("budget"))
        assertEquals("Paused — It ran for a very long time", copyFor("ceiling"))
        assertEquals("Paused — It stopped before finishing", copyFor("other"))
        assertNull(PausedTurn.fromDone(JSONObject().put("status", "completed")))
        assertNull(PausedTurn.fromDone(JSONObject().put("status", "failed").put("stopReason", "stuck")))
    }

    @Test
    fun `continue payload is an empty chat send with continue true`() {
        val payload = TurnFrames.continuePayload("agent-research", "s1")
        assertEquals("agent-research", payload.getString("agentId"))
        assertEquals("s1", payload.getString("sessionId"))
        assertEquals("", payload.getString("content"))
        assertTrue(payload.getBoolean("continue"))
        val cancel = TurnFrames.cancelPayload("agent-research", "s1")
        assertEquals(setOf("agentId", "sessionId"), cancel.keys().asSequence().toSet())
    }
}
