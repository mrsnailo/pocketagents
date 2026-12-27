package com.pocketagents.bridge

import android.util.Log
import com.pocketagents.admin.AdminGateway
import com.pocketagents.admin.GatewayPeer
import com.pocketagents.admin.GatewaySessionHandle
import com.pocketagents.admin.GatewayTls
import org.java_websocket.WebSocket
import org.java_websocket.drafts.Draft
import org.java_websocket.drafts.Draft_6455
import org.java_websocket.exceptions.InvalidDataException
import org.java_websocket.extensions.IExtension
import org.java_websocket.framing.CloseFrame
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.handshake.ServerHandshakeBuilder
import org.java_websocket.protocols.IProtocol
import org.java_websocket.protocols.Protocol
import org.java_websocket.server.SSLParametersWebSocketServerFactory
import org.java_websocket.server.WebSocketServer
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.ByteChannel
import java.nio.channels.SelectionKey
import java.nio.channels.SocketChannel
import java.util.concurrent.ConcurrentHashMap
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLParameters

/**
 * Admin Gateway listener (docs/pa-cli-design.md §3; AGENTS.md §5 owner-approved exception).
 *
 * Every listener is TLS 1.3 (wss) with the Keystore certificate (admin/GatewayTls), and
 * binds exactly one address, never 0.0.0.0:
 *  - [loopback]: 127.0.0.1, reached over USB through `adb forward`; loopback peers only.
 *  - [wifi]: the phone's current Wi-Fi IPv4 address; peers must be on that Wi-Fi subnet
 *    ([allowPeer]), which also refuses packets routed in from another interface.
 * All policy (auth, scopes, pairing, secrets) lives in [AdminGateway]; this class only moves
 * text frames.
 *
 * Handshake rules: path must be `/api/v1`; any `Origin` header is refused so a web page in
 * a phone browser cannot script the socket; the bearer token is checked before the session
 * opens, and an unauthorized socket only receives one error frame and close 4001.
 */
class AdminGatewayServer private constructor(
    address: InetSocketAddress,
    private val gateway: AdminGateway,
    sslContext: SSLContext,
    private val allowPeer: (InetAddress) -> Boolean,
    private val onListenerFailed: () -> Unit,
) : WebSocketServer(address, 1, listOf<Draft>(Draft_6455(emptyList<IExtension>(), listOf<IProtocol>(Protocol("")), MAX_FRAME_BYTES))) {

    private val handles = ConcurrentHashMap<WebSocket, GatewaySessionHandle>()

    init {
        isReuseAddr = true
        connectionLostTimeout = 30
        setWebSocketFactory(object : SSLParametersWebSocketServerFactory(sslContext, SSLParameters().apply {
            protocols = GatewayTls.PROTOCOLS
            needClientAuth = false
        }) {
            // Refuse disallowed peers right after accept, before any TLS or token work.
            override fun wrapChannel(channel: SocketChannel, key: SelectionKey?): ByteChannel {
                val peer = (channel.remoteAddress as? InetSocketAddress)?.address
                if (peer == null || !allowPeer(peer)) {
                    try { channel.close() } catch (_: IOException) { }
                    throw IOException("peer not allowed")
                }
                return super.wrapChannel(channel, key)
            }
        })
    }

    override fun onWebsocketHandshakeReceivedAsServer(conn: WebSocket, draft: Draft, request: ClientHandshake): ServerHandshakeBuilder {
        val builder = super.onWebsocketHandshakeReceivedAsServer(conn, draft, request)
        if (request.resourceDescriptor.substringBefore('?') != PATH) throw InvalidDataException(CloseFrame.POLICY_VALIDATION, "not found")
        if (request.hasFieldValue("Origin")) throw InvalidDataException(CloseFrame.POLICY_VALIDATION, "origin refused")
        if (handles.size >= MAX_SESSIONS) throw InvalidDataException(CloseFrame.TRY_AGAIN_LATER, "busy")
        val header = if (request.hasFieldValue("Authorization")) request.getFieldValue("Authorization") else null
        conn.setAttachment(gateway.authenticate(header))
        return builder
    }

    override fun onOpen(conn: WebSocket, handshake: ClientHandshake) {
        val remote = conn.remoteSocketAddress?.address
        if (remote == null || !allowPeer(remote)) {
            conn.close(CloseFrame.POLICY_VALIDATION, "peer not allowed")
            return
        }
        val auth = conn.getAttachment<AdminGateway.Auth>() ?: AdminGateway.Auth.Rejected("UNAUTHORIZED")
        conn.setAttachment(null) // the bearer token must not outlive the handshake on the socket
        val peer = object : GatewayPeer {
            override fun send(text: String) { if (conn.isOpen) conn.send(text) }
            override fun close(code: Int, reason: String) { conn.close(code, reason) }
        }
        handles[conn] = gateway.open(auth, peer)
    }

    override fun onMessage(conn: WebSocket, message: String) {
        handles[conn]?.onText?.invoke(message)
    }

    override fun onMessage(conn: WebSocket, message: ByteBuffer) {
        conn.close(CloseFrame.REFUSE, "text frames only")
    }

    override fun onClose(conn: WebSocket, code: Int, reason: String?, remote: Boolean) {
        handles.remove(conn)?.onClose?.invoke()
    }

    override fun onError(conn: WebSocket?, ex: Exception) {
        // Exception class only: messages can carry request data.
        Log.w(TAG, "ADMIN_GATEWAY_SOCKET_ERROR ${ex.javaClass.simpleName}")
        // A null connection means the listener itself failed (for example the port is taken).
        if (conn == null) onListenerFailed()
    }

    override fun onStart() {
        Log.i(TAG, "ADMIN_GATEWAY_LISTENING bind=${address.address.hostAddress} port=${address.port}")
    }

    fun stopQuietly() {
        try { stop(1_000) } catch (_: Exception) { }
    }

    companion object {
        private const val TAG = "AdminGateway"
        const val PATH = "/api/v1"
        const val DEFAULT_PORT = 8790
        const val MAX_SESSIONS = 4
        private const val MAX_FRAME_BYTES = 2 * 1024 * 1024

        /** USB: loopback only. There is deliberately no wildcard-address factory. */
        fun loopback(port: Int, gateway: AdminGateway, tls: SSLContext, onListenerFailed: () -> Unit): AdminGatewayServer {
            val address = InetSocketAddress(InetAddress.getByName("127.0.0.1"), port)
            check(address.address.isLoopbackAddress) { "ADMIN_GATEWAY_LOOPBACK_ONLY" }
            return AdminGatewayServer(address, gateway, tls, { it.isLoopbackAddress }, onListenerFailed)
        }

        /**
         * Wi-Fi: binds [wifiAddress] (the phone's address on the current Wi-Fi network) and
         * accepts only peers inside that network's [prefixLength] subnet.
         */
        fun wifi(wifiAddress: Inet4Address, prefixLength: Int, port: Int, gateway: AdminGateway, tls: SSLContext, onListenerFailed: () -> Unit): AdminGatewayServer {
            check(!wifiAddress.isAnyLocalAddress && !wifiAddress.isLoopbackAddress && !wifiAddress.isLinkLocalAddress && !wifiAddress.isMulticastAddress) {
                "ADMIN_GATEWAY_WIFI_ADDRESS_INVALID"
            }
            check(prefixLength in 8..32) { "ADMIN_GATEWAY_WIFI_PREFIX_INVALID" }
            return AdminGatewayServer(InetSocketAddress(wifiAddress, port), gateway, tls,
                { peer -> peer is Inet4Address && sameSubnet(peer, wifiAddress, prefixLength) }, onListenerFailed)
        }

        fun sameSubnet(a: Inet4Address, b: Inet4Address, prefixLength: Int): Boolean {
            val mask = if (prefixLength == 0) 0 else -1 shl (32 - prefixLength)
            fun Inet4Address.bits() = address.fold(0) { acc, byte -> (acc shl 8) or (byte.toInt() and 0xff) }
            return (a.bits() and mask) == (b.bits() and mask)
        }
    }
}
