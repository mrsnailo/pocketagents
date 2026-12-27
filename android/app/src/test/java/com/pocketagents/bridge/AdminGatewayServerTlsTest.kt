package com.pocketagents.bridge

import com.pocketagents.admin.AdminGateway
import com.pocketagents.admin.ConfirmationRequest
import com.pocketagents.admin.GatewayHost
import com.pocketagents.admin.GatewayScopePolicy
import com.pocketagents.admin.GatewayTls
import com.pocketagents.admin.InMemoryAdminTokenStore
import com.pocketagents.admin.PairingManager
import com.pocketagents.admin.Spake2
import com.pocketagents.admin.UpstreamFactory
import org.java_websocket.client.WebSocketClient
import org.java_websocket.handshake.ServerHandshake
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.net.Inet4Address
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URI
import java.security.KeyFactory
import java.security.cert.CertificateFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * The real listener over a real TLS socket: TLS 1.3 only, the expected certificate, no
 * plaintext, and a full SPAKE2 pairing that ends with a device token. The production key
 * lives in the Android Keystore; this test uses a test-only PEM key with the same
 * [GatewayTls] wiring (test-only key in src/test/resources/admin).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AdminGatewayServerTlsTest {
    private val sharedPolicy = listOf("../../shared/protocol/gateway-scopes.json", "../shared/protocol/gateway-scopes.json").map(::File).first { it.isFile }
    private lateinit var tls: GatewayTls
    private lateinit var executor: ScheduledExecutorService
    private lateinit var store: InMemoryAdminTokenStore
    private lateinit var server: AdminGatewayServer
    private var port = 0

    private val host = object : GatewayHost {
        override val appVersion = "0.11.0"
        override val certFingerprint: String get() = tls.fingerprint
        override fun remoteStatus(): JSONObject = JSONObject()
        override fun runtimeState() = "ACTIVE"
        override fun runtimeReady() = true
        override fun wakeRuntime() {}
        override fun requestConfirmation(request: ConfirmationRequest, onDecision: (Boolean) -> Unit) = onDecision(true)
        override fun saveProviderKey(provider: String, key: String) {}
        override fun removeProviderKey(provider: String) {}
        override fun sessionsChanged() {}
    }

    @Before
    fun setUp() {
        fun resource(name: String) = javaClass.getResourceAsStream("/admin/$name")!!.use { it.readBytes() }
        val keyDer = Base64.getMimeDecoder().decode(String(resource("test-gateway-key.pem")).lines().filterNot { it.startsWith("-----") }.joinToString(""))
        val key = KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(keyDer))
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(resource("test-gateway-cert.pem").inputStream()) as X509Certificate
        tls = GatewayTls(key, cert)
        executor = Executors.newSingleThreadScheduledExecutor()
        store = InMemoryAdminTokenStore()
        val gateway = AdminGateway(GatewayScopePolicy.parse(sharedPolicy.readText()), store, PairingManager(store).also { pairing = it }, host,
            UpstreamFactory { error("no runtime in this test") }, executor)
        port = ServerSocket(0).use { it.localPort }
        server = AdminGatewayServer.loopback(port, gateway, tls.sslContext()) {}
        server.start()
        waitForListener()
    }

    private lateinit var pairing: PairingManager

    @After
    fun tearDown() {
        server.stopQuietly()
        executor.shutdownNow()
    }

    private fun waitForListener() {
        repeat(50) {
            try { java.net.Socket("127.0.0.1", port).close(); return } catch (_: Exception) { Thread.sleep(50) }
        }
        error("listener did not start")
    }

    /** Trust-anything client: the test checks the certificate itself, like `pa` pins it. */
    private fun clientContext(protocol: String = "TLSv1.3"): SSLContext = SSLContext.getInstance(protocol).apply {
        init(null, arrayOf<TrustManager>(object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }), null)
    }

    private class Client(uri: URI, context: SSLContext) : WebSocketClient(uri) {
        val frames = LinkedBlockingQueue<JSONObject>()
        init { setSocketFactory(context.socketFactory) }
        // The certificate is pinned by fingerprint, not by hostname (like `pa`).
        override fun onSetSSLParameters(sslParameters: javax.net.ssl.SSLParameters) {}
        override fun onOpen(handshakedata: ServerHandshake?) {}
        override fun onMessage(message: String) { frames.add(JSONObject(message)) }
        override fun onClose(code: Int, reason: String?, remote: Boolean) {}
        override fun onError(ex: Exception?) {}
        fun next(type: String): JSONObject {
            while (true) {
                val frame = frames.poll(5, TimeUnit.SECONDS) ?: error("no $type frame")
                if (frame.getString("type") == type) return frame.getJSONObject("payload")
            }
        }
        fun request(type: String, payload: JSONObject): JSONObject {
            send(JSONObject().put("v", 1).put("id", "req-$type").put("type", type).put("ts", 1).put("payload", payload).toString())
            return next(type)
        }
    }

    @Test
    fun `serves TLS 1_3 with the gateway certificate`() {
        val socket = clientContext().socketFactory.createSocket("127.0.0.1", port) as SSLSocket
        socket.use {
            it.startHandshake()
            assertEquals("TLSv1.3", it.session.protocol)
            val cert = it.session.peerCertificates.single() as X509Certificate
            assertEquals(tls.fingerprint, GatewayTls.sha256Hex(cert.encoded))
        }
    }

    @Test
    fun `refuses TLS 1_2 and plaintext`() {
        val legacy = clientContext("TLSv1.2").socketFactory.createSocket("127.0.0.1", port) as SSLSocket
        legacy.enabledProtocols = arrayOf("TLSv1.2")
        assertThrows(Exception::class.java) { legacy.use { it.startHandshake() } }

        val plain = object : WebSocketClient(URI("ws://127.0.0.1:$port/api/v1")) {
            val frames = LinkedBlockingQueue<String>()
            override fun onOpen(handshakedata: ServerHandshake?) {}
            override fun onMessage(message: String) { frames.add(message) }
            override fun onClose(code: Int, reason: String?, remote: Boolean) {}
            override fun onError(ex: Exception?) {}
        }
        assertFalse(plain.connectBlocking(3, TimeUnit.SECONDS) && plain.frames.poll(2, TimeUnit.SECONDS) != null)
        plain.close()
    }

    @Test
    fun `full SPAKE2 pairing over the TLS socket issues a token`() {
        val code = pairing.startPairing()!!.code
        val client = Client(URI("wss://127.0.0.1:$port/api/v1"), clientContext())
        assertTrue(client.connectBlocking(5, TimeUnit.SECONDS))
        assertFalse(client.next("gateway.ready").getBoolean("paired"))
        val seen = GatewayTls.sha256Hex((client.socket as SSLSocket).session.peerCertificates.single().encoded)
        assertEquals(tls.fingerprint, seen)

        val party = Spake2.partyA(Spake2.pairingScalar(code), Spake2.pairingAad(seen))
        val start = client.request("gateway.pake.start", JSONObject().put("pA", Base64.getEncoder().encodeToString(party.message)))
        assertTrue(start.getBoolean("ok"))
        val keys = party.finish(Base64.getDecoder().decode(start.getString("pB")))
        val confirm = client.request("gateway.pake.confirm", JSONObject().put("cA", Base64.getEncoder().encodeToString(keys.confirmA)))
        assertTrue(confirm.getBoolean("ok"))
        assertTrue(Spake2.confirmationMatches(keys.confirmB, Base64.getDecoder().decode(confirm.getString("cB"))))
        val paired = client.request("gateway.pair", JSONObject().put("name", "test-mac"))
        assertTrue(paired.toString(), paired.getBoolean("ok"))
        assertNotNull(store.validate(paired.getString("token")))
        client.closeBlocking()
    }

    @Test
    fun `wifi listener refuses wildcard and checks the subnet`() {
        val gateway = AdminGateway(GatewayScopePolicy.parse(sharedPolicy.readText()), store, pairing, host, UpstreamFactory { error("unused") }, executor)
        val any = InetAddress.getByName("0.0.0.0") as Inet4Address
        assertThrows(IllegalStateException::class.java) { AdminGatewayServer.wifi(any, 24, port + 1, gateway, tls.sslContext()) {} }
        val loop = InetAddress.getByName("127.0.0.1") as Inet4Address
        assertThrows(IllegalStateException::class.java) { AdminGatewayServer.wifi(loop, 24, port + 1, gateway, tls.sslContext()) {} }
        val phone = InetAddress.getByName("192.168.1.23") as Inet4Address
        fun v4(s: String) = InetAddress.getByName(s) as Inet4Address
        assertTrue(AdminGatewayServer.sameSubnet(v4("192.168.1.80"), phone, 24))
        assertFalse(AdminGatewayServer.sameSubnet(v4("192.168.2.80"), phone, 24))
        assertFalse(AdminGatewayServer.sameSubnet(v4("10.0.0.5"), phone, 24))
        assertTrue(AdminGatewayServer.sameSubnet(v4("10.1.200.3"), v4("10.1.0.9"), 16))
    }
}
