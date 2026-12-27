package com.pocketagents.bridge

import com.pocketagents.admin.UpstreamFactory
import com.pocketagents.admin.UpstreamLink
import com.pocketagents.admin.UpstreamListener
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One loopback runtime-bridge connection per Admin Gateway session. Frames are relayed as
 * raw text (unlike [BridgeClient], which routes some types to typed callbacks and drops
 * them otherwise). The runtime answers each request on the socket that sent it, so a
 * dedicated connection per computer keeps replies from mixing with the app's own clients.
 */
class OkHttpUpstreamFactory(
    /** Current (port, token) of the loopback bridge, or null when unknown. */
    private val bridgeEndpoint: () -> Pair<Int, String>?,
) : UpstreamFactory {
    private val client = OkHttpClient.Builder()
        .pingInterval(15, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .connectTimeout(3, TimeUnit.SECONDS)
        .build()

    override fun open(listener: UpstreamListener): UpstreamLink {
        val endpoint = bridgeEndpoint()
        val ready = AtomicBoolean(false)
        val closed = AtomicBoolean(false)
        fun closedOnce() { if (closed.compareAndSet(false, true)) listener.onClosed(!ready.get()) }
        if (endpoint == null) {
            closedOnce()
            return object : UpstreamLink { override fun send(text: String) {}; override fun close() {} }
        }
        val (port, token) = endpoint
        val request = Request.Builder().url("ws://127.0.0.1:$port").header("x-token", token).build()
        val socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val hello = JSONObject()
                    .put("v", 1).put("id", UUID.randomUUID().toString()).put("type", "hello").put("ts", System.currentTimeMillis())
                    .put("payload", JSONObject().put("capabilities", JSONArray(listOf("gateway"))).put("token", token))
                webSocket.send(hello.toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (!ready.get()) {
                    val type = try { JSONObject(text).optString("type") } catch (_: Exception) { "" }
                    if (type == "ready") { ready.set(true); listener.onReady(); return }
                }
                listener.onFrame(text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = closedOnce()
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = closedOnce()
        })
        return object : UpstreamLink {
            override fun send(text: String) { socket.send(text) }
            override fun close() { socket.close(1000, "gateway session closed") }
        }
    }
}
