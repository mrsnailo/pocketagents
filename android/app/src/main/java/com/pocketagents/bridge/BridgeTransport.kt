package com.pocketagents.bridge

import org.json.JSONObject

/**
 * Narrow seam over [BridgeClient] used by feature view models.
 *
 * Keeping the transport abstract lets unit tests assert the exact frames a view
 * model emits without spinning up a real loopback WebSocket server.
 */
interface BridgeTransport {
    var onReady: ReadyCallback?
    var onError: ErrorCallback?
    var onMessage: MessageCallback?
    var onDisconnected: (() -> Unit)?

    fun isConnected(): Boolean
    fun connect(resumeFromSeq: Int = 0)
    fun disconnect()
    fun send(type: String, payload: JSONObject, id: String? = null)
}
