package com.pocketagents.ui

import com.pocketagents.bridge.BridgeTransport
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArrayList

data class SentFrame(val type: String, val payload: JSONObject, val id: String?)

class FakeTransport : BridgeTransport {
    override var onReady: ((Int) -> Unit)? = null
    override var onError: ((Int, String, Boolean) -> Unit)? = null
    override var onMessage: ((String, JSONObject, Int) -> Unit)? = null
    override var onDisconnected: (() -> Unit)? = null

    val sent = CopyOnWriteArrayList<SentFrame>()
    var connected = false
    var autoReady = true

    override fun isConnected(): Boolean = connected

    override fun connect(resumeFromSeq: Int) {
        if (autoReady) ready()
    }

    fun ready() {
        connected = true
        onReady?.invoke(0)
    }

    override fun disconnect() {
        connected = false
        onDisconnected?.invoke()
    }

    override fun send(type: String, payload: JSONObject, id: String?) {
        sent.add(SentFrame(type, payload, id))
    }

    fun last(type: String): SentFrame? = sent.lastOrNull { it.type == type }

    fun emit(type: String, payload: JSONObject) {
        onMessage?.invoke(type, payload, 0)
    }
}
