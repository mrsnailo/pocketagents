package com.pocketagents.ui

import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.bridge.BridgeClient
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.DataOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

private fun readFully(input: InputStream, n: Int): ByteArray {
    val buf = ByteArray(n)
    var read = 0
    while (read < n) {
        val r = input.read(buf, read, n - read)
        if (r < 0) throw EOFException()
        read += r
    }
    return buf
}

private fun readFrame(input: InputStream): Pair<Int, String>? {
    val b1 = input.read()
    if (b1 < 0) return null
    val b2 = input.read()
    if (b2 < 0) return null
    val opcode = b1 and 0x0F
    val masked = (b2 and 0x80) != 0
    var len = b2 and 0x7F
    if (len == 126) {
        val b = readFully(input, 2)
        len = ((b[0].toInt() and 0xFF) shl 8) or (b[1].toInt() and 0xFF)
    } else if (len == 127) {
        var v = 0L
        for (i in 0 until 8) v = (v shl 8) or (readFully(input, 1)[0].toInt() and 0xFF).toLong()
        len = v.toInt()
    }
    val maskKey = if (masked) readFully(input, 4) else ByteArray(0)
    val payload = readFully(input, len)
    val text = if (masked) {
        payload.mapIndexed { i, b -> (b.toInt() xor maskKey[i % 4].toInt()).toChar() }.joinToString("")
    } else {
        String(payload, StandardCharsets.UTF_8)
    }
    return opcode to text
}

private fun writeFrame(output: OutputStream, opcode: Int, text: String) {
    val payload = text.toByteArray(StandardCharsets.UTF_8)
    val out = DataOutputStream(output)
    out.writeByte(0x80 or opcode)
    when {
        payload.size <= 125 -> out.writeByte(payload.size)
        payload.size <= 65535 -> {
            out.writeByte(126)
            out.writeShort(payload.size)
        }
        else -> {
            out.writeByte(127)
            out.writeLong(payload.size.toLong())
        }
    }
    out.write(payload)
    out.flush()
}

private fun performHandshake(input: InputStream, output: OutputStream): Boolean {
    val reader = java.io.BufferedReader(java.io.InputStreamReader(input, StandardCharsets.ISO_8859_1))
    var key: String? = null
    var line = reader.readLine()
    while (line != null && line.isNotEmpty()) {
        if (line.lowercase().startsWith("sec-websocket-key:")) {
            key = line.substringAfter(":").trim()
        }
        line = reader.readLine()
    }
    if (key == null) return false
    val digest = MessageDigest.getInstance("SHA-1").digest((key + WS_GUID).toByteArray(StandardCharsets.UTF_8))
    val accept = Base64.getEncoder().encodeToString(digest)
    val response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n"
    output.write(response.toByteArray(StandardCharsets.ISO_8859_1))
    output.flush()
    return true
}

private fun readyFrame(serverSeq: Int): String {
    return JSONObject().apply {
        put("v", 1)
        put("id", "s")
        put("type", "ready")
        put("ts", System.currentTimeMillis())
        put("payload", JSONObject().put("ok", true).put("serverSeq", serverSeq))
    }.toString()
}

private class FakeWsServer(private val onText: (text: String, send: (String) -> Unit) -> Unit) {
    val port: Int
    val currentSocket = AtomicReference<Socket?>(null)
    val lastSender = AtomicReference<((String) -> Unit)?>(null)
    private val serverSocket: ServerSocket
    private val running = AtomicBoolean(true)

    init {
        serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        port = serverSocket.localPort
        thread(isDaemon = true, name = "fake-ws-accept") {
            while (running.get()) {
                try {
                    val socket = serverSocket.accept()
                    thread(isDaemon = true, name = "fake-ws-client") {
                        try { serve(socket) } catch (_: Exception) { } finally {
                            try { socket.close() } catch (_: Exception) { }
                        }
                    }
                } catch (_: Exception) { break }
            }
        }
    }

    private fun serve(socket: Socket) {
        currentSocket.set(socket)
        val input = socket.getInputStream()
        val output = socket.getOutputStream()
        if (!performHandshake(input, output)) return
        val send = { text: String -> writeFrame(output, 1, text) }
        lastSender.set(send)
        while (true) {
            readFrame(input)?.let { (opcode, text) ->
                if (opcode == 8) return@let
                onText(text, send)
            } ?: break
        }
    }

    fun stop() {
        running.set(false)
        try { serverSocket.close() } catch (_: Exception) { }
    }
}

private fun frame(type: String, payload: JSONObject, id: String = "s"): String {
    return JSONObject().apply {
        put("v", 1)
        put("id", id)
        put("type", type)
        put("ts", System.currentTimeMillis())
        put("payload", payload)
    }.toString()
}

private fun waitFor(condition: () -> Boolean, timeoutMs: Long = 5000): Boolean {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (System.currentTimeMillis() < deadline) {
        if (condition()) return true
        try { Thread.sleep(25L) } catch (_: InterruptedException) { break }
    }
    return condition()
}

class ChatViewModelTest {
    @Test
    fun `usage opens an older session absent from the inbox cache through runtime validation`() {
        val vm = connectAndHandshake()
        try {
            assertTrue(vm.uiState.sessions.isEmpty())
            vm.openUsageSession("agent-old", "archived-session")
            assertTrue(waitFor({ framesFromClient.any { text ->
                val frame = JSONObject(text)
                frame.optString("type") == "sessions.switch" && frame.getJSONObject("payload").optString("sessionId") == "archived-session"
            } }))
            val request = framesFromClient.map { JSONObject(it) }.first { it.optString("type") == "sessions.switch" }.getJSONObject("payload")
            assertEquals("agent-old", request.getString("agentId"))
            vm.handleIncomingFrame("sessions.switched", JSONObject().put("ok", true).put("agentId", "agent-old").put("sessionId", "archived-session"))
            assertEquals("archived-session", vm.uiState.sessionId)
        } finally { vm.disconnect(); server.stop() }
    }


    @Test
    fun `failed chat completion stops streaming and shows an error without reconnecting`() {
        val vm = newViewModel(dummyClient())
        vm.handleIncomingFrame("chat.delta", JSONObject().put("messageId", "partial").put("delta", "partial answer").put("done", false))
        vm.handleIncomingFrame("chat.done", JSONObject().put("status", "failed"))
        assertFalse(vm.uiState.isStreaming)
        assertEquals("ERROR", vm.uiState.lifecycle)
    }


    private lateinit var server: FakeWsServer
    private lateinit var client: BridgeClient
    private val framesFromClient = CopyOnWriteArrayList<String>()

    private fun dummyClient(): BridgeClient = BridgeClient("ws://127.0.0.1:1", "test-token")

    private fun newViewModel(client: BridgeClient, sessionId: String = "sess-1"): ChatViewModel {
        return ChatViewModel.createForTest(client, sessionId)
    }

    /** Start a fake bridge, connect the client, wire the view model, complete hello/ready handshake. */
    private fun connectAndHandshake(sessionId: String = "sess-1"): ChatViewModel {
        server = FakeWsServer { text, send ->
            framesFromClient.add(text)
            val msg = JSONObject(text)
            if (msg.optString("type") == "hello") send(readyFrame(7))
        }
        client = BridgeClient("ws://127.0.0.1:${server.port}", "test-token")
        val viewModel = newViewModel(client, sessionId)
        viewModel.observeState { /* notifications not asserted in wire tests */ }
        viewModel.connect()
        assertTrue(waitFor({ client.isConnected() && client.getServerSeq() > 0 }))
        return viewModel
    }

    private fun approvalPayload(approvalId: String = "app-1"): JSONObject {
        return JSONObject().apply {
            put("approvalId", approvalId)
            put("taskId", "task-1")
            put("runId", "run-1")
            put("kind", "tool_call")
            put("toolName", "web_search")
            put("summary", "Search leads")
            put("payload", JSONObject().put("query", "leads"))
            put("expiresAt", System.currentTimeMillis() + 60_000)
            put("policy", "wake_and_ask")
            put("notify", true)
        }
    }

    @Test
    fun `chat delta appends a new streaming agent message`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame(
            "chat.delta",
            JSONObject().apply {
                put("messageId", "m-agent-1")
                put("blockId", "b-1")
                put("blockType", "markdown")
                put("delta", "Hello ")
                put("done", false)
            },
        )

        assertEquals(1, states.last().messages.size)
        val msg = states.last().messages.single()
        assertEquals(Sender.AGENT, msg.sender)
        assertEquals("m-agent-1", msg.id)
        assertEquals("Hello ", msg.text)
        assertTrue(states.last().isStreaming)
    }

    @Test
    fun `continued chat delta appends to the in-flight message`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("chat.delta", JSONObject().apply {
            put("messageId", "m-agent-1")
            put("delta", "Hello ")
            put("done", false)
        })
        viewModel.handleIncomingFrame("chat.delta", JSONObject().apply {
            put("messageId", "m-agent-1")
            put("delta", "world")
            put("done", false)
        })

        assertEquals(1, states.last().messages.size)
        assertEquals("Hello world", states.last().messages.single().text)
        assertTrue(states.last().isStreaming)
    }

    @Test
    fun `chat delta done stops streaming`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("chat.delta", JSONObject().apply {
            put("messageId", "m-agent-1")
            put("delta", "Hi")
            put("done", true)
        })

        assertFalse(states.last().isStreaming)
    }

    @Test
    fun `approval request sets pending approval and clears streaming`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("chat.delta", JSONObject().apply {
            put("messageId", "m-agent-1")
            put("delta", "need approval")
            put("done", false)
        })
        assertTrue(states.last().isStreaming)

        viewModel.handleIncomingFrame("approval.request", approvalPayload())

        val state = states.last()
        assertFalse(state.isStreaming)
        val pending = state.pendingApproval
        assertNotNull(pending)
        assertEquals("app-1", pending?.approvalId)
        assertEquals("web_search", pending?.toolName)
        assertEquals("Search leads", pending?.summary)
        assertTrue(pending!!.notify)
    }

    @Test
    fun `onApprove clears the pending approval`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("approval.request", approvalPayload())
        assertNotNull(states.last().pendingApproval)

        viewModel.onApprove("app-1")
        // Not cleared yet; waits for the runtime's approval.decided acknowledgment.
        assertNotNull(viewModel.uiState.pendingApproval)
        viewModel.handleIncomingFrame("approval.decided", JSONObject().apply {
            put("approvalId", "app-1")
            put("status", "approved")
        })
        assertNull(states.last().pendingApproval)
    }

    @Test
    fun `onReject clears the pending approval`() {
        val viewModel = newViewModel(dummyClient())
        viewModel.handleIncomingFrame("approval.request", approvalPayload("app-2"))
        viewModel.onReject("app-2")
        assertNotNull(viewModel.uiState.pendingApproval)
        viewModel.handleIncomingFrame("approval.decided", JSONObject().apply {
            put("approvalId", "app-2")
            put("status", "rejected")
        })
        assertNull(viewModel.uiState.pendingApproval)
    }

    @Test
    fun `onSend optimistically appends a user message`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.onSend("find acme leads")

        val state = states.last()
        assertEquals(1, state.messages.size)
        assertEquals(Sender.USER, state.messages.single().sender)
        assertEquals("find acme leads", state.messages.single().text)
    }

    @Test
    fun `wire onSend transmits chat send and onApprove transmits approval decide`() {
        val viewModel = connectAndHandshake()

        viewModel.onSend("find acme leads")
        assertTrue(waitFor({ framesFromClient.any { JSONObject(it).optString("type") == "chat.send" } }))
        val sent = framesFromClient.first { JSONObject(it).optString("type") == "chat.send" }
        val payload = JSONObject(sent).optJSONObject("payload") ?: error("no payload")
        assertEquals("agent-lead-gen", payload.optString("agentId"))
        assertEquals("sess-1", payload.optString("sessionId"))
        assertEquals("find acme leads", payload.optString("content"))

        viewModel.handleIncomingFrame("approval.request", approvalPayload())
        viewModel.onApprove("app-1")
        assertTrue(waitFor({ framesFromClient.any { JSONObject(it).optString("type") == "approval.decide" } }))
        val decide = framesFromClient.first { JSONObject(it).optString("type") == "approval.decide" }
        val dPayload = JSONObject(decide).optJSONObject("payload") ?: error("no payload")
        assertEquals("app-1", dPayload.optString("approvalId"))
        assertEquals("approve", dPayload.optString("decision"))
        // Not cleared until the runtime acknowledges the decision.
        assertNotNull(viewModel.uiState.pendingApproval)
        viewModel.handleIncomingFrame("approval.decided", JSONObject().apply {
            put("approvalId", "app-1")
            put("status", "approved")
        })
        assertNull(viewModel.uiState.pendingApproval)
    }

    @Test
    fun `wire onReject transmits approval decide with decision reject`() {
        val viewModel = connectAndHandshake()

        viewModel.handleIncomingFrame("approval.request", approvalPayload("app-2"))
        viewModel.onReject("app-2")
        assertTrue(waitFor({ framesFromClient.any { JSONObject(it).optString("type") == "approval.decide" } }))
        val decide = framesFromClient.first { JSONObject(it).optString("type") == "approval.decide" }
        val dPayload = JSONObject(decide).optJSONObject("payload") ?: error("no payload")
        assertEquals("app-2", dPayload.optString("approvalId"))
        assertEquals("reject", dPayload.optString("decision"))
        assertNotNull(viewModel.uiState.pendingApproval)
        viewModel.handleIncomingFrame("approval.decided", JSONObject().apply {
            put("approvalId", "app-2")
            put("status", "rejected")
        })
        assertNull(viewModel.uiState.pendingApproval)
    }

    @Test
    fun `switching projects swaps active project and preserves per-project drafts`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.switchProject("proj-a")
        assertEquals("proj-a", viewModel.uiState.activeProjectId)
        assertEquals("", states.last().draft)

        viewModel.setDraft("draft for a")
        assertEquals("draft for a", viewModel.uiState.draft)

        viewModel.switchProject("proj-b")
        assertEquals("proj-b", viewModel.uiState.activeProjectId)
        assertEquals("", states.last().draft) // project b has no draft yet

        viewModel.setDraft("draft for b")
        assertEquals("draft for b", viewModel.uiState.draft)

        // Switching back to project a restores its unsent draft.
        viewModel.switchProject("proj-a")
        assertEquals("proj-a", viewModel.uiState.activeProjectId)
        assertEquals("draft for a", viewModel.uiState.draft)

        // The drafts map retains both drafts keyed by project id.
        assertEquals("draft for a", viewModel.uiState.drafts["proj-a"])
        assertEquals("draft for b", viewModel.uiState.drafts["proj-b"])
    }

    @Test
    fun `projects list frame populates projects and selects the first`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("projects.list", JSONObject().apply {
            put("projects", JSONArray().apply {
                put(JSONObject().put("id", "p-1").put("name", "One").put("type", "git_repo").put("workspaceDir", "/a").put("createdAt", 1L))
                put(JSONObject().put("id", "p-2").put("name", "Two").put("type", "notes_only").put("workspaceDir", "").put("createdAt", 2L))
            })
        })

        val state = states.last()
        assertEquals(2, state.projects.size)
        assertEquals("p-1", state.activeProjectId)
        assertEquals("git_repo", state.projects[0].type)
        assertEquals("notes_only", state.projects[1].type)
        assertEquals("One", state.projects[0].name)
        assertEquals("/a", state.projects[0].workspaceDir)
    }

    @Test
    fun `projects created frame adds a project and selects it when none is active`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("projects.created", JSONObject().apply {
            put("ok", true)
            put("project", JSONObject().put("id", "p-new").put("name", "New").put("type", "single_file").put("workspaceDir", "/b").put("createdAt", 3L))
        })

        val state = states.last()
        assertEquals(1, state.projects.size)
        assertEquals("p-new", state.activeProjectId)
        assertEquals("single_file", state.projects.single().type)
    }

    @Test
    fun `chat status tool_running sets the status pulse and idle clears it`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("chat.status", JSONObject().apply {
            put("status", "tool_running")
            put("toolId", "call-1")
        })
        assertEquals("tool_running", states.last().chatStatus)

        viewModel.handleIncomingFrame("chat.status", JSONObject().apply {
            put("status", "waiting_approval")
        })
        assertEquals("waiting_approval", states.last().chatStatus)

        viewModel.handleIncomingFrame("chat.status", JSONObject().apply { put("status", "idle") })
        assertNull(states.last().chatStatus)

        viewModel.handleIncomingFrame("chat.status", JSONObject().apply { put("status", "tool_done") })
        assertNull(states.last().chatStatus)
    }

    @Test
    fun `chat status clears on terminal chat done and on resync`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("chat.status", JSONObject().apply { put("status", "tool_running") })
        assertEquals("tool_running", states.last().chatStatus)

        viewModel.handleIncomingFrame("chat.done", JSONObject().apply { put("status", "completed") })
        assertNull(states.last().chatStatus)

        viewModel.handleIncomingFrame("chat.status", JSONObject().apply { put("status", "waiting_approval") })
        assertEquals("waiting_approval", states.last().chatStatus)

        viewModel.handleIncomingFrame("chat.history", JSONObject().apply { put("messages", JSONArray()) })
        assertNull(states.last().chatStatus)
    }

    @Test
    fun `chat status ignores frames for a different session or agent`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("chat.status", JSONObject().apply {
            put("status", "tool_running")
            put("sessionId", "other-session-id-1234")
        })
        assertNull(states.last().chatStatus)

        viewModel.handleIncomingFrame("chat.status", JSONObject().apply {
            put("status", "tool_running")
            put("agentId", "other-agent-id-5678")
        })
        assertNull(states.last().chatStatus)
    }

    @Test
    fun `switching agent clears chat status`() {
        val viewModel = newViewModel(dummyClient())
        val states = CopyOnWriteArrayList<ChatUiState>()
        viewModel.observeState { states.add(it) }

        viewModel.handleIncomingFrame("chat.status", JSONObject().apply {
            put("status", "tool_running")
        })
        assertEquals("tool_running", states.last().chatStatus)

        viewModel.setSelectedAgent("different-agent")
        assertNull(states.last().chatStatus)
    }

    private fun sentFrames(type: String) = framesFromClient.map { JSONObject(it) }.filter { it.optString("type") == type }
        .map { it.optJSONObject("payload") ?: JSONObject() }

    private fun openProject(viewModel: ChatViewModel, projectId: String) {
        viewModel.handleIncomingFrame("projects.list", JSONObject().put("projects", JSONArray()
            .put(JSONObject().put("id", projectId).put("name", "P").put("type", "notes_only"))))
        viewModel.handleIncomingFrame("projects.switched", JSONObject().put("ok", true))
    }

    @Test
    fun `model and skill picked for one message go with that send only`() {
        val viewModel = connectAndHandshake()
        viewModel.setMessageModel("@reasoning")
        viewModel.setMessageSkill("pdf")
        viewModel.onSend("read the report")
        assertTrue(waitFor({ framesFromClient.any { JSONObject(it).optString("type") == "chat.send" } }))
        val payload = JSONObject(framesFromClient.first { JSONObject(it).optString("type") == "chat.send" }).optJSONObject("payload") ?: error("no payload")
        assertEquals("model_group", payload.optJSONObject("route")?.optString("kind"))
        assertEquals("@reasoning", payload.optJSONObject("route")?.optString("group"))
        assertEquals("pdf", payload.optString("skill"))
        assertEquals(null, viewModel.uiState.messageModel)
        assertEquals(null, viewModel.uiState.messageSkill)
        viewModel.setMessageModel("gpt-whatever")
        assertEquals(null, viewModel.uiState.messageModel)
    }

    @Test
    fun `turns activity names every working agent and replaces the guess`() {
        val viewModel = connectAndHandshake()
        viewModel.handleIncomingFrame("turns.activity", JSONObject().put("active", 2).put("turns", org.json.JSONArray()
            .put(JSONObject().put("sessionId", "s-a").put("agentId", "agent-a").put("kind", "schedule"))
            .put(JSONObject().put("sessionId", "s-b").put("agentId", "agent-b").put("kind", "chat"))))
        assertEquals(listOf("agent-a", "agent-b"), viewModel.uiState.workingAgentIds)
        viewModel.handleIncomingFrame("turns.activity", JSONObject().put("active", 0).put("turns", org.json.JSONArray()))
        assertEquals(emptyList<String>(), viewModel.uiState.workingAgentIds)
    }

    @Test
    fun `retry replaces the last answer and does not send the message again`() {
        val viewModel = connectAndHandshake()
        viewModel.handleIncomingFrame("chat.history", JSONObject().put("sessionId", viewModel.sessionId).put("messages", JSONArray()
            .put(JSONObject().put("id", "u1").put("role", "user").put("content", "tell me a story").put("ts", 1))
            .put(JSONObject().put("id", "a1").put("role", "assistant").put("content", "old answer").put("ts", 2))))
        assertTrue(viewModel.retryLastMessage())
        assertEquals(listOf("u1"), viewModel.uiState.messages.map { it.id })
        assertTrue(viewModel.uiState.isAwaitingResponse)
        assertTrue(waitFor({ sentFrames("chat.send").isNotEmpty() }))
        val frame = sentFrames("chat.send").last()
        assertTrue(frame.optBoolean("retry"))
        assertEquals("tell me a story", frame.optString("content"))
        assertEquals(viewModel.sessionId, frame.optString("sessionId"))
    }

    @Test
    fun `a turn of the open chat run by another client is read back and previews refresh`() {
        val viewModel = connectAndHandshake()
        openProject(viewModel, "proj-a")
        assertTrue(waitFor({ sentFrames("projects.switch").isNotEmpty() }))
        Thread.sleep(200)
        val resyncs = sentFrames("chat.resync").size
        val lists = sentFrames("sessions.list").size
        // Another project's turn changes nothing here.
        viewModel.handleIncomingFrame("turn.finished", JSONObject().put("sessionId", viewModel.sessionId).put("projectId", "proj-b").put("status", "completed"))
        // The pa CLI ran a turn in the open chat: this client saw none of its frames.
        viewModel.handleIncomingFrame("turn.finished", JSONObject().put("sessionId", viewModel.sessionId).put("projectId", "proj-a").put("status", "completed"))
        assertTrue(waitFor({ sentFrames("chat.resync").size == resyncs + 1 }))
        assertTrue(waitFor({ sentFrames("sessions.list").size > lists }))
        // A turn this client followed to chat.done needs no reload.
        viewModel.handleIncomingFrame("chat.done", JSONObject().put("sessionId", viewModel.sessionId).put("status", "completed"))
        viewModel.handleIncomingFrame("turn.finished", JSONObject().put("sessionId", viewModel.sessionId).put("projectId", "proj-a").put("status", "completed"))
        Thread.sleep(200)
        assertEquals(resyncs + 1, sentFrames("chat.resync").size)
    }

    @Test
    fun `the project the app opens is opened on the runtime and chat frames name it`() {
        val viewModel = connectAndHandshake()
        openProject(viewModel, "proj-a")
        assertTrue(waitFor({ sentFrames("projects.switch").any { it.optString("projectId") == "proj-a" } }))
        viewModel.onSend("hello")
        assertTrue(waitFor({ sentFrames("chat.send").isNotEmpty() }))
        assertEquals("proj-a", sentFrames("chat.send").first().optString("projectId"))
        viewModel.setSelectedAgent("agent-research")
        assertTrue(waitFor({ sentFrames("chat.resync").isNotEmpty() }))
        assertEquals("proj-a", sentFrames("chat.resync").last().optString("projectId"))
    }

    @Test
    fun `a session stored in another project is dropped for a fresh one here`() {
        val viewModel = connectAndHandshake("foreign-session")
        openProject(viewModel, "proj-a")
        viewModel.handleIncomingFrame("chat.history", JSONObject().put("sessionId", viewModel.sessionId).put("ok", false)
            .put("reason", "SESSION_IN_OTHER_PROJECT").put("error", JSONObject().put("code", "SESSION_IN_OTHER_PROJECT").put("projectId", "proj-b"))
            .put("messages", JSONArray()))
        val replaced = viewModel.sessionId
        viewModel.handleIncomingFrame("chat.history", JSONObject().put("sessionId", "foreign-session").put("ok", false)
            .put("error", JSONObject().put("code", "SESSION_IN_OTHER_PROJECT").put("projectId", "proj-b")).put("messages", JSONArray()))
        assertEquals(replaced, viewModel.sessionId)
        assertTrue(replaced != "foreign-session")
        assertTrue(waitFor({ sentFrames("chat.resync").any { it.optString("sessionId") == replaced } }))
    }

    @Test
    fun `a refused send to another project's session keeps the text and moves to this project's chat`() {
        val viewModel = connectAndHandshake("foreign-session")
        openProject(viewModel, "proj-a")
        val current = viewModel.sessionId
        viewModel.onSend("keep this")
        viewModel.handleIncomingFrame("chat.done", JSONObject().put("sessionId", current).put("status", "failed")
            .put("error", JSONObject().put("code", "SESSION_IN_OTHER_PROJECT").put("projectId", "proj-b")
                .put("message", "This chat belongs to another project.")))
        assertFalse(viewModel.uiState.isAwaitingResponse)
        assertEquals("keep this", viewModel.uiState.draft)
        assertTrue(viewModel.sessionId != current)
        assertEquals("This chat belongs to another project.", viewModel.uiState.responseError)
    }

    @Test
    fun `runtime on another project is switched back instead of forking the chat`() {
        val viewModel = connectAndHandshake()
        openProject(viewModel, "proj-a")
        val before = sentFrames("projects.switch").size
        val session = viewModel.sessionId
        viewModel.handleIncomingFrame("chat.history", JSONObject().put("sessionId", session).put("ok", false)
            .put("error", JSONObject().put("code", "PROJECT_NOT_ACTIVE").put("projectId", "proj-z")).put("messages", JSONArray()))
        assertTrue(waitFor({ sentFrames("projects.switch").size > before }))
        assertEquals("proj-a", sentFrames("projects.switch").last().optString("projectId"))
        assertEquals(session, viewModel.sessionId)
    }

    @Test
    fun `history marks where the saved summary ends and keeps every message`() {
        val viewModel = newViewModel(dummyClient(), "sess-1")
        viewModel.handleIncomingFrame("chat.history", JSONObject().put("sessionId", "sess-1")
            .put("messages", JSONArray()
                .put(JSONObject().put("id", "u1").put("role", "user").put("content", "old question").put("ts", 1))
                .put(JSONObject().put("id", "a1").put("role", "assistant").put("content", "old answer").put("ts", 2))
                .put(JSONObject().put("id", "u2").put("role", "user").put("content", "new question").put("ts", 3)))
            .put("compaction", JSONObject().put("firstKeptMessageId", "u2").put("coversThroughSeq", 2)))
        val messages = viewModel.uiState.messages
        assertEquals(3, messages.size)
        assertEquals(listOf(false, false, true), messages.map { it.summarizedBefore })
    }

    @Test
    fun `compact chat sends chat compact for the current thread and resyncs on success`() {
        val viewModel = connectAndHandshake()
        viewModel.compactChat()
        assertTrue(viewModel.uiState.isCompacting)
        assertTrue(waitFor({ sentFrames("chat.compact").isNotEmpty() }))
        val compact = sentFrames("chat.compact").single()
        assertEquals(viewModel.sessionId, compact.optString("sessionId"))
        assertEquals(viewModel.selectedAgentId, compact.optString("agentId"))
        viewModel.compactChat()
        assertEquals("one request at a time", 1, sentFrames("chat.compact").size)
        val resyncs = sentFrames("chat.resync").size
        viewModel.handleIncomingFrame("chat.compacted", JSONObject().put("sessionId", viewModel.sessionId).put("ok", true))
        assertFalse(viewModel.uiState.isCompacting)
        assertEquals("Earlier messages summarized", viewModel.uiState.statusSlip)
        assertTrue(waitFor({ sentFrames("chat.resync").size > resyncs }))
        viewModel.compactChat()
        viewModel.handleIncomingFrame("chat.compacted", JSONObject().put("sessionId", viewModel.sessionId).put("ok", false)
            .put("reason", "NOTHING_TO_COMPACT").put("message", "Nothing older than the latest turn to summarize."))
        assertEquals("Nothing older than the latest turn to summarize.", viewModel.uiState.statusSlip)
        assertFalse(viewModel.uiState.isCompacting)
    }

    @Test
    fun `each send carries one client message id and a duplicate reply resyncs without an error`() {
        val viewModel = connectAndHandshake()
        viewModel.onSend("submit it")
        assertTrue(waitFor({ sentFrames("chat.send").isNotEmpty() }))
        val first = sentFrames("chat.send").single().optString("clientMessageId")
        assertTrue(first.isNotBlank())
        viewModel.onSend("submit it")
        assertEquals("a second tap while waiting sends nothing", 1, sentFrames("chat.send").size)
        val resyncs = sentFrames("chat.resync").size
        viewModel.handleIncomingFrame("chat.done", JSONObject().put("sessionId", viewModel.sessionId).put("status", "duplicate")
            .put("clientMessageId", first))
        assertFalse(viewModel.uiState.isAwaitingResponse)
        assertNull(viewModel.uiState.responseError)
        assertTrue(waitFor({ sentFrames("chat.resync").size > resyncs }))
        viewModel.onSend("next message")
        assertTrue(waitFor({ sentFrames("chat.send").size == 2 }))
        assertTrue(sentFrames("chat.send")[1].optString("clientMessageId") != first)
    }

    @Test
    fun `a send queued while disconnected keeps its client message id`() {
        val viewModel = newViewModel(dummyClient())
        viewModel.onSend("queued text")
        val queued = viewModel.javaClass.getDeclaredField("pendingChatSends").apply { isAccessible = true }.get(viewModel) as List<*>
        val item = queued.single()!!
        val id = item.javaClass.getDeclaredField("clientMessageId").apply { isAccessible = true }.get(item) as String
        assertTrue(id.isNotBlank())
        viewModel.disconnect()
    }

    @Test
    fun `switching project never carries the previous project's session`() {
        val viewModel = newViewModel(dummyClient(), "session-in-a")
        viewModel.handleIncomingFrame("projects.list", JSONObject().put("projects", JSONArray()
            .put(JSONObject().put("id", "proj-a").put("name", "A")).put(JSONObject().put("id", "proj-b").put("name", "B"))))
        viewModel.switchProject("proj-b")
        assertTrue(viewModel.sessionId != "session-in-a")
        assertEquals(viewModel.sessionId, viewModel.uiState.sessionId)
        assertTrue(viewModel.uiState.messages.isEmpty())
    }

}

/** Agent catalogue requests must wait for authentication, and refresh must keep selection. */
class AgentCatalogueConnectionTest {
    @Test
    fun `agent catalogue waits for ready and preserves selection on refresh`() {
        val received = CopyOnWriteArrayList<String>()
        val catalogueResponses = java.util.concurrent.atomic.AtomicInteger(0)
        val hello = java.util.concurrent.CountDownLatch(1)
        val releaseReady = java.util.concurrent.CountDownLatch(1)
        val server = FakeWsServer { text, send ->
            val type = JSONObject(text).optString("type")
            received.add(type)
            if (type == "hello") {
                hello.countDown()
                releaseReady.await(3, java.util.concurrent.TimeUnit.SECONDS)
                send(readyFrame(1))
            }
            if (type == "agents.list") {
                val response = catalogueResponses.incrementAndGet()
                send(frame("agents.list", JSONObject().put("agents", org.json.JSONArray().apply {
                    put(JSONObject().put("id", "agent-a").put("name", "A"))
                    put(JSONObject().put("id", "agent-b").put("name", "B$response"))
                })))
            }
            if (type == "skills.listForAgent") {
                send(frame("skills.listForAgent", JSONObject().put("skills", org.json.JSONArray())))
            }
        }
        val client = BridgeClient("ws://127.0.0.1:${server.port}", "test-token")
        val model = AgentViewModel.createForTest(client)
        try {
            model.connect()
            assertTrue(hello.await(3, java.util.concurrent.TimeUnit.SECONDS))
            assertEquals(listOf("hello"), received.toList())
            releaseReady.countDown()
            assertTrue(waitFor({ model.uiState.agents.size == 2 }))
            model.selectAgent("agent-b")
            model.fetchAgents()
            assertTrue(waitFor({ received.count { it == "agents.list" } >= 2 }))
            assertTrue(waitFor({ model.uiState.agents.lastOrNull()?.name == "B2" }))
            assertEquals("agent-b", model.uiState.selectedAgentId)
            assertEquals(1, received.count { it == "hello" })
        } finally {
            releaseReady.countDown()
            model.disconnect()
            server.stop()
        }
    }
}

/** agents.create / agents.delete round-trips through a real BridgeClient and the agent view models. */
class AgentMutationConnectionTest {
    private val agentsJson = org.json.JSONArray().apply {
        put(JSONObject().put("id", "agent-lead-gen").put("name", "Lead Gen"))
        put(JSONObject().put("id", "agent-b").put("name", "B"))
    }

    @Test
    fun `create settles on its own broadcast, ignores others, and surfaces duplicate names`() {
        val created = CopyOnWriteArrayList<JSONObject>()
        val server = FakeWsServer { text, send ->
            val msg = JSONObject(text)
            when (msg.optString("type")) {
                "hello" -> send(readyFrame(1))
                "agents.list" -> send(frame("agents.list", JSONObject().put("agents", agentsJson)))
                "agents.create" -> {
                    val payload = msg.getJSONObject("payload")
                    created.add(payload)
                    if (payload.getString("name") == "Lead Gen") {
                        send(frame("agents.created", JSONObject().put("ok", false).put("requestId", msg.getString("id")).put("reason", "NAME_TAKEN")))
                    } else {
                        // Another client's broadcast arrives first and must not settle this request.
                        send(frame("agents.created", JSONObject().put("ok", true).put("requestId", "someone-else")
                            .put("agent", JSONObject().put("id", "agent-other").put("name", "Other"))))
                        send(frame("agents.created", JSONObject().put("ok", true).put("requestId", msg.getString("id"))
                            .put("agent", JSONObject().put("id", "agent-new").put("name", payload.getString("name")))))
                    }
                }
            }
        }
        val model = AgentViewModel.createForTest(BridgeClient("ws://127.0.0.1:${server.port}", "test-token"))
        try {
            model.connect()
            assertTrue(waitFor({ model.uiState.agents.size == 2 }))

            model.createAgent(AgentCreateForm())
            assertTrue("invalid forms are never sent", created.isEmpty())

            model.createAgent(AgentCreateForm(name = "Lead Gen"))
            assertTrue(waitFor({ model.uiState.mutation.failureReason == "NAME_TAKEN" }))
            assertFalse(model.uiState.mutation.inFlight)
            model.clearMutationFailure()
            assertTrue(waitFor({ model.uiState.mutation.failureReason == null }))

            model.createAgent(AgentCreateForm(name = " Writer ", approvalMode = "plan_only"))
            assertTrue(waitFor({ model.uiState.mutation.createdAgentId == "agent-new" }))
            assertEquals("Writer", created.last().getString("name"))
            assertEquals("plan_only", created.last().getString("approvalMode"))
        } finally {
            model.disconnect()
            server.stop()
        }
    }

    @Test
    fun `delete reports the last-agent refusal and confirms success`() {
        val server = FakeWsServer { text, send ->
            val msg = JSONObject(text)
            when (msg.optString("type")) {
                "hello" -> send(readyFrame(1))
                "agents.list" -> send(frame("agents.list", JSONObject().put("agents", agentsJson)))
                "agents.delete" -> {
                    val agentId = msg.getJSONObject("payload").getString("agentId")
                    val reply = if (agentId == "agent-b") JSONObject().put("ok", true).put("agentId", agentId).put("deletedSessions", 1)
                    else JSONObject().put("ok", false).put("agentId", agentId).put("reason", "LAST_AGENT")
                    send(frame("agents.deleted", reply.put("requestId", msg.getString("id"))))
                }
            }
        }
        val model = AgentViewModel.createForTest(BridgeClient("ws://127.0.0.1:${server.port}", "test-token"))
        try {
            model.connect()
            assertTrue(waitFor({ model.uiState.agents.size == 2 }))
            model.deleteAgent("agent-lead-gen")
            assertTrue(waitFor({ model.uiState.mutation.failureReason == "LAST_AGENT" }))
            model.deleteAgent("agent-b")
            assertTrue(waitFor({ model.uiState.mutation.deletedAgentId == "agent-b" }))
        } finally {
            model.disconnect()
            server.stop()
        }
    }

    @Test
    fun `mutations without a connection fail fast`() {
        val model = AgentViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "test-token"))
        model.createAgent(AgentCreateForm(name = "Writer"))
        assertEquals(AgentViewModel.MUTATION_NOT_CONNECTED, model.uiState.mutation.failureReason)
        assertFalse(model.uiState.mutation.inFlight)
    }

    @Test
    fun `chat inbox drops a deleted agent and moves the selection off it`() {
        val client = BridgeClient("ws://127.0.0.1:1", "test-token")
        val model = ChatViewModel.createForTest(client)
        try {
            model.connect() // wires the catalogue callbacks; the connection itself fails harmlessly
            client.onAgentsList!!(JSONObject().put("agents", agentsJson))
            assertTrue(waitFor({ model.uiState.agents.size == 2 }))
            model.setSelectedAgent("agent-lead-gen")
            model.handleIncomingFrame("agents.deleted", JSONObject().put("ok", false).put("requestId", "r").put("agentId", "agent-lead-gen"))
            assertEquals("a refused delete changes nothing", 2, model.uiState.agents.size)
            model.handleIncomingFrame("agents.deleted", JSONObject().put("ok", true).put("requestId", "r").put("agentId", "agent-lead-gen"))
            assertEquals(listOf("agent-b"), model.uiState.agents.map { it.id })
            assertEquals("agent-b", model.uiState.selectedAgentId)
        } finally {
            model.disconnect()
        }
    }
}
