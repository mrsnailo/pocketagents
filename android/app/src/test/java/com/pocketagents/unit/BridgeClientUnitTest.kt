package com.pocketagents.unit

import com.pocketagents.bridge.BridgeClient
import org.junit.After
import org.junit.Before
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue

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
    when {
        len == 126 -> {
            val b = readFully(input, 2)
            len = ((b[0].toInt() and 0xFF) shl 8) or (b[1].toInt() and 0xFF)
        }
        len == 127 -> {
            var v = 0L
            for (i in 0 until 8) {
                v = (v shl 8) or (readFully(input, 1)[0].toInt() and 0xFF).toLong()
            }
            len = v.toInt()
        }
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
        System.err.println("[FakeWsServer] accepted connection")
        currentSocket.set(socket)
        val input = socket.getInputStream()
        val output = socket.getOutputStream()
        if (!performHandshake(input, output)) {
            System.err.println("[FakeWsServer] handshake failed")
            return
        }
        System.err.println("[FakeWsServer] handshake done")
        val send = { text: String -> writeFrame(output, 1, text) }
        lastSender.set(send)
        while (true) {
            readFrame(input)?.let { (opcode, text) ->
                if (opcode == 8) return@let
                System.err.println("[FakeWsServer] client->server: $text")
                onText(text, send)
            } ?: break
        }
        System.err.println("[FakeWsServer] connection closed")
    }

    fun stop() {
        running.set(false)
        try { serverSocket.close() } catch (_: Exception) { }
    }
}

private fun frame(type: String, payload: org.json.JSONObject, id: String = "s", seq: Int = 0): String {
    return org.json.JSONObject().apply {
        put("v", 1)
        put("id", id)
        put("type", type)
        put("ts", System.currentTimeMillis())
        if (seq > 0) put("seq", seq)
        put("payload", payload)
    }.toString()
}

private fun readyFrame(serverSeq: Int, seq: Int): String {
    return frame("ready", org.json.JSONObject().apply {
        put("ok", true)
        put("serverSeq", serverSeq)
    }, seq = seq)
}

private fun errorFrame(code: Int, message: String, retryable: Boolean): String {
    return frame("error", org.json.JSONObject().apply {
        put("code", code)
        put("message", message)
        put("retryable", retryable)
    })
}

private fun pingFrame(ts: Long = System.currentTimeMillis()): String {
    return frame("ping", org.json.JSONObject().put("ts", ts))
}

private fun waitFor(condition: () -> Boolean, timeoutMs: Long = 5000): Boolean {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (System.currentTimeMillis() < deadline) {
        if (condition()) return true
        try { Thread.sleep(25L) } catch (_: InterruptedException) { break }
    }
    return condition()
}

private fun awaitLatch(latch: CountDownLatch, timeout: Long = 5): Boolean {
    return try { latch.await(timeout, TimeUnit.SECONDS) } catch (_: InterruptedException) { false }
}

private fun helloCount(list: CopyOnWriteArrayList<String>): Int {
    return list.count { org.json.JSONObject(it).optString("type") == "hello" }
}

private fun lastHelloPayload(list: CopyOnWriteArrayList<String>): org.json.JSONObject? {
    return list.asReversed().firstOrNull { org.json.JSONObject(it).optString("type") == "hello" }
        ?.let { org.json.JSONObject(it).optJSONObject("payload") }
}

class BridgeClientTest {

    private lateinit var server: FakeWsServer
    private lateinit var client: BridgeClient
    private val framesFromClient = CopyOnWriteArrayList<String>()

    @Before
    fun setUp() {
        server = FakeWsServer { text, send ->
            framesFromClient.add(text)
            val msg = org.json.JSONObject(text)
            when (msg.optString("type")) {
                "hello" -> {
                    System.err.println("[FakeWsServer] <- hello, replying ready")
                    send(readyFrame(4242, 1))
                    System.err.println("[FakeWsServer] -> ready sent")
                }
                "ping" -> {
                    System.err.println("[FakeWsServer] <- ping, replying pong")
                    send(frame("pong", org.json.JSONObject(), id = "s-pong"))
                    System.err.println("[FakeWsServer] -> pong sent")
                }
            }
        }
        client = BridgeClient("ws://127.0.0.1:${server.port}", "test-token")
    }

    @After
    fun tearDown() {
        client.disconnect()
        server.stop()
    }

    private fun waitForConnected() {
        assertTrue(waitFor({ client.isConnected() && client.getServerSeq() > 0 }))
    }

    @Test
    fun `hello handshake yields ready and connected state`() {
        val readyLatch = CountDownLatch(1)
        var readySeq = -1
        client.onReady = { seq -> readySeq = seq; readyLatch.countDown() }
        client.connect()
        assertTrue(awaitLatch(readyLatch))
        assertEquals(4242, readySeq)
        assertTrue(client.isConnected())
        assertEquals(4242, client.getServerSeq())

        assertTrue(waitFor({ helloCount(framesFromClient) >= 1 }))
        val hello = lastHelloPayload(framesFromClient) ?: error("no hello frame sent")
        assertNotNull(hello)
        assertEquals("test-token", hello.optString("token"))
        val capabilities = hello.optJSONArray("capabilities")
        assertNotNull(capabilities)
        assertEquals(2, capabilities.length())
        assertEquals("chat", capabilities.getString(0))
        assertEquals("approvals", capabilities.getString(1))
    }

    @Test
    fun `ping is answered with pong`() {
        client.connect()
        waitForConnected()
        server.lastSender.get()?.invoke(pingFrame())
        assertTrue(waitFor({ framesFromClient.any { org.json.JSONObject(it).optString("type") == "pong" } }))
    }

    @Test
    fun `non-retryable error closes and does not reconnect`() {
        val errorLatch = CountDownLatch(1)
        var errCode = -1
        var errMessage = ""
        var retryable = true
        client.onError = { code, message, rt ->
            errCode = code
            errMessage = message
            retryable = rt
            errorLatch.countDown()
        }
        client.connect()
        waitForConnected()

        server.lastSender.get()?.invoke(errorFrame(1001, "BAD_FRAME", false))
        assertTrue(awaitLatch(errorLatch))
        assertEquals(1001, errCode)
        assertEquals("BAD_FRAME", errMessage)
        assertFalse(retryable)
        assertTrue(waitFor({ !client.isConnected() }))
        assertFalse(client.isConnected())

        Thread.sleep(1200)
        assertEquals(1, helloCount(framesFromClient))
    }

    @Test
    fun `retryable error notifies and stays connected`() {
        val errorLatch = CountDownLatch(1)
        client.onError = { _, _, _ -> errorLatch.countDown() }
        client.connect()
        waitForConnected()
        server.lastSender.get()?.invoke(errorFrame(2003, "QUEUE_FULL", true))
        assertTrue(awaitLatch(errorLatch))
        assertTrue(client.isConnected())

        Thread.sleep(1200)
        assertEquals(1, helloCount(framesFromClient))
    }

    @Test
    fun `unexpected disconnect reconnects with resumeFromSeq`() {
        client.connect()
        waitForConnected()
        assertEquals(1, client.getLastAckedSeq())

        server.currentSocket.get()?.close()

        assertTrue(waitFor({ helloCount(framesFromClient) >= 2 }, 15000))
        val payload = lastHelloPayload(framesFromClient) ?: error("no reconnect hello")
        assertEquals(1, payload.optInt("resumeFromSeq", -1))
        assertTrue(waitFor({ client.isConnected() }, 5000))
    }

    @Test
    fun `disconnect cancels pending reconnect`() {
        client.connect()
        waitForConnected()
        server.currentSocket.get()?.close()
        Thread.sleep(300)
        client.disconnect()
        Thread.sleep(1500)
        assertEquals(1, helloCount(framesFromClient))
        assertFalse(client.isConnected())
    }

    @Test
    fun `send transmits framed message`() {
        client.connect()
        waitForConnected()
        val payload = org.json.JSONObject().apply {
            put("agentId", "a1")
            put("content", "hi")
        }
        client.send("chat.send", payload, "msg-1")
        assertTrue(waitFor({ framesFromClient.any { org.json.JSONObject(it).optString("type") == "chat.send" } }))
        val sent = framesFromClient.first { org.json.JSONObject(it).optString("type") == "chat.send" }
        assertEquals("msg-1", org.json.JSONObject(sent).optString("id"))
        assertEquals("hi", org.json.JSONObject(sent).optJSONObject("payload")?.optString("content"))
    }

    @Test
    fun `unsolicited frames route to onMessage`() {
        val latch = CountDownLatch(1)
        var gotType = ""
        client.onMessage = { type, _, _ -> gotType = type; latch.countDown() }
        client.connect()
        waitForConnected()
        server.lastSender.get()?.invoke(frame("job.status", org.json.JSONObject().put("state", "done"), id = "s-1", seq = 7))
        assertTrue(awaitLatch(latch))
        assertEquals("job.status", gotType)
        assertEquals(7, client.getLastAckedSeq())
    }

    @Test
    fun `sendScheduleUpdate frame contains all fields`() {
        client.connect()
        waitForConnected()
        client.sendScheduleUpdate(
            id = "sched-1",
            projectId = "proj-1",
            agentId = "agent-1",
            cronExpr = "0 9 * * *",
            runAt = null,
            nextRun = System.currentTimeMillis() + 3600000,
            enabled = true,
            wakePolicy = "scoped_preauth",
            preauthJson = null,
        )
        assertTrue(waitFor({ framesFromClient.any { org.json.JSONObject(it).optString("type") == "schedule.update" } }))
        val sent = framesFromClient.first { org.json.JSONObject(it).optString("type") == "schedule.update" }
        val payload = org.json.JSONObject(sent).optJSONObject("payload")
        assertNotNull(payload)
        val schedule = payload.optJSONObject("schedule")
        assertNotNull(schedule)
        assertEquals("sched-1", schedule.optString("id"))
        assertEquals("proj-1", schedule.optString("projectId"))
        assertEquals("agent-1", schedule.optString("agentId"))
        assertEquals("0 9 * * *", schedule.optString("cronExpr"))
        assertNull(schedule.opt("runAt"))
        assertTrue(schedule.optBoolean("enabled"))
        assertEquals("scoped_preauth", schedule.optString("wakePolicy"))
        assertNull(schedule.opt("preauthJson"))
    }
}
