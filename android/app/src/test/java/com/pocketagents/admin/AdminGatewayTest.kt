package com.pocketagents.admin

import org.json.JSONObject
import java.util.Base64
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

class AdminGatewayTest {
    private class FakePeer : GatewayPeer {
        val sent = CopyOnWriteArrayList<JSONObject>()
        var closedWith: Int? = null
        override fun send(text: String) { sent.add(JSONObject(text)) }
        override fun close(code: Int, reason: String) { closedWith = code }
        fun types() = sent.map { it.getString("type") }
        fun last(type: String) = sent.last { it.getString("type") == type }.getJSONObject("payload")
        fun raw() = sent.joinToString("\n") { it.toString() }
    }

    private class FakeUpstream : UpstreamFactory {
        val opened = CopyOnWriteArrayList<Pair<UpstreamListener, MutableList<JSONObject>>>()
        /** Indexes (into [opened]) of links the gateway closed. */
        val closed = java.util.concurrent.CopyOnWriteArraySet<Int>()
        override fun open(listener: UpstreamListener): UpstreamLink {
            val sent = CopyOnWriteArrayList<JSONObject>()
            opened.add(listener to sent)
            val index = opened.size - 1
            return object : UpstreamLink {
                override fun send(text: String) { sent.add(JSONObject(text)) }
                override fun close() { closed.add(index) }
            }
        }
        fun listener() = opened.last().first
        fun sent() = opened.lastOrNull()?.second.orEmpty()
        fun sentTypes() = sent().map { it.getString("type") }
    }

    private class FakeHost : GatewayHost {
        override val appVersion = "0.7.0"
        override val certFingerprint = "ab".repeat(32)
        @Volatile var ready = true
        var wakes = 0
        val confirmations = CopyOnWriteArrayList<Pair<ConfirmationRequest, (Boolean) -> Unit>>()
        val saved = mutableMapOf<String, String>()
        val removed = mutableListOf<String>()
        override fun remoteStatus(): JSONObject = JSONObject().put("enabled", true)
        override fun runtimeState() = if (ready) "ACTIVE" else "ASLEEP"
        override fun runtimeReady() = ready
        override fun wakeRuntime() { wakes++ }
        override fun requestConfirmation(request: ConfirmationRequest, onDecision: (Boolean) -> Unit) { confirmations.add(request to onDecision) }
        override fun saveProviderKey(provider: String, key: String) { saved[provider] = key }
        override fun removeProviderKey(provider: String) { removed.add(provider) }
        override fun sessionsChanged() {}
    }

    private val sharedFile = listOf("../../shared/protocol/gateway-scopes.json", "../shared/protocol/gateway-scopes.json").map(::File).first { it.isFile }
    private lateinit var executor: ScheduledExecutorService
    private lateinit var store: InMemoryAdminTokenStore
    private lateinit var pairing: PairingManager
    private lateinit var host: FakeHost
    private lateinit var upstream: FakeUpstream
    private lateinit var gateway: AdminGateway

    @Before
    fun setUp() {
        executor = Executors.newSingleThreadScheduledExecutor()
        store = InMemoryAdminTokenStore()
        pairing = PairingManager(store)
        host = FakeHost()
        upstream = FakeUpstream()
        gateway = AdminGateway(GatewayScopePolicy.parse(sharedFile.readText()), store, pairing, host, upstream, executor,
            runtimeWaitMs = 3_000, confirmTimeoutMs = 2_000)
    }

    @After
    fun tearDown() { executor.shutdownNow() }

    private fun idle() { executor.submit {}.get(2, TimeUnit.SECONDS) }

    private fun frame(type: String, payload: JSONObject = JSONObject(), id: String = "req-$type") =
        JSONObject().put("v", 1).put("id", id).put("type", type).put("ts", 1).put("payload", payload).toString()

    private fun connect(scopes: Set<GatewayScope>?): Triple<FakePeer, GatewaySessionHandle, String?> {
        val peer = FakePeer()
        val token = scopes?.let { store.issue("MacBook", it, 60_000).token }
        val auth = gateway.authenticate(token?.let { "Bearer $it" })
        val handle = gateway.open(auth, peer)
        idle()
        return Triple(peer, handle, token)
    }

    private fun runtimeReplies(type: String, payload: JSONObject) { upstream.listener().onFrame(frame(type, payload, "srv")); idle() }

    /** `pa pair`'s SPAKE2 steps on [handle]; returns the gateway.pake.confirm reply. */
    private fun pake(peer: FakePeer, handle: GatewaySessionHandle, code: String, cert: String = host.certFingerprint): JSONObject {
        val client = Spake2.partyA(Spake2.pairingScalar(code), Spake2.pairingAad(cert))
        handle.onText(frame("gateway.pake.start", JSONObject().put("pA", Base64.getEncoder().encodeToString(client.message)))); idle()
        val start = peer.last("gateway.pake.start")
        assertTrue(start.toString(), start.getBoolean("ok"))
        val keys = client.finish(Base64.getDecoder().decode(start.getString("pB")))
        handle.onText(frame("gateway.pake.confirm", JSONObject().put("cA", Base64.getEncoder().encodeToString(keys.confirmA)))); idle()
        val reply = peer.last("gateway.pake.confirm")
        if (reply.getBoolean("ok")) assertTrue(Spake2.confirmationMatches(keys.confirmB, Base64.getDecoder().decode(reply.getString("cB"))))
        return reply
    }

    @Test
    fun `anonymous socket may only pair`() {
        val (peer, handle) = connect(null)
        assertEquals(false, peer.last("gateway.ready").getBoolean("paired"))
        handle.onText(frame("agents.list")); idle()
        assertEquals("NOT_PAIRED", peer.last("error.forbidden").getString("reason"))
        assertTrue(upstream.opened.isEmpty())
    }

    @Test
    fun `bad token gets one error and close 4001`() {
        val peer = FakePeer()
        gateway.open(gateway.authenticate("Bearer not-a-token"), peer); idle()
        assertEquals(listOf("error"), peer.types())
        assertEquals(AdminGateway.CLOSE_UNAUTHORIZED, peer.closedWith)
    }

    @Test
    fun `pairing needs the code and the owner's confirmation`() {
        val code = pairing.startPairing()!!.code
        val (peer, handle) = connect(null)
        val wrong = if (code == "111111") "222222" else "111111"
        val bad = pake(peer, handle, wrong)
        assertEquals("INVALID_CODE", bad.getString("reason"))
        assertEquals(4, bad.getInt("attemptsLeft"))
        // Without a confirmed exchange on this socket, gateway.pair is refused.
        handle.onText(frame("gateway.pair", JSONObject().put("code", code).put("name", "MacBook"))); idle()
        assertEquals("PAKE_REQUIRED", peer.last("gateway.pair").getString("reason"))
        assertTrue(host.confirmations.isEmpty())

        assertTrue(pake(peer, handle, code).getBoolean("ok"))
        handle.onText(frame("gateway.pair", JSONObject().put("name", "MacBook").put("scopes", org.json.JSONArray(listOf("read", "chat"))))); idle()
        assertTrue("gateway.pair.pending" in peer.types())
        val (request, decide) = host.confirmations.single()
        assertEquals(ConfirmationRequest.Kind.PAIR, request.kind)
        assertEquals(setOf(GatewayScope.READ, GatewayScope.CHAT), request.scopes)
        assertTrue(store.listActive().isEmpty())
        decide(true); idle()
        val reply = peer.last("gateway.pair")
        assertTrue(reply.getBoolean("ok"))
        val device = store.validate(reply.getString("token"))!!
        assertEquals(setOf(GatewayScope.READ, GatewayScope.CHAT), device.scopes)
    }

    @Test
    fun `a man-in-the-middle certificate fails pairing even with the right code`() {
        val code = pairing.startPairing()!!.code
        val (peer, handle) = connect(null)
        val reply = pake(peer, handle, code, cert = "cd".repeat(32))
        assertEquals("INVALID_CODE", reply.getString("reason"))
        assertFalse(reply.has("cB"))
        handle.onText(frame("gateway.pair", JSONObject().put("name", "Mallory"))); idle()
        assertEquals("PAKE_REQUIRED", peer.last("gateway.pair").getString("reason"))
        assertTrue(host.confirmations.isEmpty())
    }

    @Test
    fun `pake frames reject garbage and confirm without start`() {
        pairing.startPairing()
        val (peer, handle) = connect(null)
        handle.onText(frame("gateway.pake.confirm", JSONObject().put("cA", "AAAA"))); idle()
        assertEquals("PAKE_NOT_STARTED", peer.last("gateway.pake.confirm").getString("reason"))
        handle.onText(frame("gateway.pake.start", JSONObject().put("pA", "not base64!"))); idle()
        assertEquals("INVALID_MESSAGE", peer.last("gateway.pake.start").getString("reason"))
        handle.onText(frame("gateway.pake.start", JSONObject().put("pA", Base64.getEncoder().encodeToString(ByteArray(65))))); idle()
        assertEquals("INVALID_MESSAGE", peer.last("gateway.pake.start").getString("reason"))
    }

    @Test
    fun `denied or unanswered pairing issues no token`() {
        val code = pairing.startPairing()!!.code
        val (peer, handle) = connect(null)
        pake(peer, handle, code)
        handle.onText(frame("gateway.pair", JSONObject().put("name", "MacBook"))); idle()
        host.confirmations.single().second(false); idle()
        assertEquals("DENIED", peer.last("gateway.pair").getString("reason"))
        assertFalse(peer.last("gateway.pair").has("token"))
        assertTrue(store.listActive().isEmpty())

        val code2 = pairing.startPairing()!!.code
        pake(peer, handle, code2)
        handle.onText(frame("gateway.pair", JSONObject().put("name", "MacBook"))); idle()
        Thread.sleep(2_300); idle() // confirmTimeoutMs = 2 s
        assertEquals("DENIED", peer.last("gateway.pair").getString("reason"))
        assertTrue(store.listActive().isEmpty())
    }

    @Test
    fun `out-of-scope and unknown frames are rejected and never forwarded`() {
        val (peer, handle) = connect(setOf(GatewayScope.READ))
        handle.onText(frame("agents.update", JSONObject().put("agentId", "a"))); idle()
        val forbidden = peer.last("error.forbidden")
        assertEquals("admin:config", forbidden.getString("requiredScope"))
        assertEquals("req-agents.update", forbidden.getString("replyTo"))
        handle.onText(frame("browser.action")); idle()
        assertEquals("UNKNOWN_FRAME", peer.last("error.forbidden").getString("reason"))
        handle.onText(frame("chat.send", JSONObject().put("agentId", "a").put("content", "hi"))); idle()
        assertEquals("chat", peer.last("error.forbidden").getString("requiredScope"))
        assertTrue(upstream.opened.isEmpty())
    }

    @Test
    fun `allowed frames are forwarded verbatim and replies filtered by scope`() {
        val (peer, handle) = connect(setOf(GatewayScope.READ))
        handle.onText(frame("agents.list")); idle()
        upstream.listener().onReady(); idle()
        assertEquals(listOf("agents.list"), upstream.sentTypes())
        assertEquals("req-agents.list", upstream.sent().single().getString("id"))

        runtimeReplies("agents.list", JSONObject().put("agents", org.json.JSONArray()))
        runtimeReplies("chat.delta", JSONObject().put("delta", "secret chat"))
        runtimeReplies("git.credentials.persist", JSONObject().put("value", "ghp_x"))
        runtimeReplies("browser.action", JSONObject())
        runtimeReplies("approval.request", JSONObject().put("approvalId", "ap1"))
        assertEquals(listOf("gateway.ready", "agents.list", "approval.request"), peer.types())
    }

    @Test
    fun `revoking a device closes its session and blocks the token at once`() {
        val (peer, _, token) = connect(GatewayScope.ALL)
        val id = store.validate(token!!)!!.id
        assertTrue(gateway.revokeDevice(id)); idle()
        assertEquals(AdminGateway.CLOSE_UNAUTHORIZED, peer.closedWith)
        assertEquals("TOKEN_REVOKED", peer.last("error").getString("reason"))
        assertTrue(gateway.authenticate("Bearer $token") is AdminGateway.Auth.Rejected)
    }

    @Test
    fun `a token revoked elsewhere fails on the next frame`() {
        val (peer, handle, token) = connect(GatewayScope.ALL)
        store.revoke(store.validate(token!!)!!.id)
        handle.onText(frame("agents.list")); idle()
        assertEquals("TOKEN_REVOKED", peer.last("error").getString("reason"))
        assertEquals(AdminGateway.CLOSE_UNAUTHORIZED, peer.closedWith)
        assertTrue(upstream.opened.isEmpty())
    }

    @Test
    fun `provider key set is confirmed on the phone, validated, then stored natively`() {
        val (peer, handle) = connect(setOf(GatewayScope.READ, GatewayScope.ADMIN_SECRETS))
        val key = "gsk_fixture_key_1234567890"
        handle.onText(frame("secrets.set", JSONObject().put("provider", "groq").put("value", key))); idle()
        assertTrue("secrets.set.pending" in peer.types())
        assertTrue(upstream.opened.isEmpty())
        val (request, decide) = host.confirmations.single()
        assertEquals(ConfirmationRequest.Kind.SET_PROVIDER_KEY, request.kind)
        assertFalse(request.detail.contains(key))
        decide(true); idle()
        upstream.listener().onReady(); idle()
        val test = upstream.sent().single()
        assertEquals("keys.test", test.getString("type"))
        assertEquals(true, test.getJSONObject("payload").getBoolean("save"))
        assertTrue(host.saved.isEmpty())
        runtimeReplies("keys.tested", JSONObject().put("provider", "groq").put("ok", true).put("saved", true))
        assertEquals(key, host.saved["groq"])
        assertTrue("validation link closed after success", 0 in upstream.closed)
        val reply = peer.last("secrets.set")
        assertTrue(reply.getBoolean("ok"))
        assertFalse("keys.tested is consumed by the gateway", "keys.tested" in peer.types())
        assertFalse("the key never goes back to the computer", peer.raw().contains(key))
    }

    @Test
    fun `a device key test is never mistaken for the key validation`() {
        val (peer, handle) = connect(GatewayScope.ALL)
        // The device's own stored-key test travels on the session's upstream…
        handle.onText(frame("keys.test", JSONObject().put("provider", "kilo"), id = "dev-test")); idle()
        val sessionLink = upstream.opened.single()
        handle.onText(frame("secrets.set", JSONObject().put("provider", "kilo").put("value", "kilo_fixture_key"))); idle()
        host.confirmations.single().second(true); idle()
        // …while validation always gets a connection of its own.
        assertEquals(2, upstream.opened.size)
        val validation = upstream.opened[1]
        sessionLink.first.onReady(); validation.first.onReady(); idle()
        assertEquals(listOf("keys.test"), sessionLink.second.map { it.getString("type") })
        assertTrue(validation.second.single().getJSONObject("payload").getBoolean("save"))
        // The device test answers first with ok=true (keyless provider): delivered, never consumed.
        sessionLink.first.onFrame(frame("keys.tested", JSONObject().put("provider", "kilo").put("ok", true), "srv")); idle()
        assertTrue(host.saved.isEmpty())
        assertTrue("keys.tested" in peer.types())
        validation.first.onFrame(frame("keys.tested", JSONObject().put("provider", "kilo").put("ok", false).put("error", "401"), "srv")); idle()
        assertTrue("an unvalidated key is never stored", host.saved.isEmpty())
        assertEquals("VALIDATION_FAILED", peer.last("secrets.set").getString("reason"))
    }

    @Test
    fun `a session upstream that fails before ready cannot leak into validation`() {
        // Round-2 repro (R2-1): device keys.test queued, session link closes before ready.
        val (peer, handle) = connect(GatewayScope.ALL)
        handle.onText(frame("keys.test", JSONObject().put("provider", "kilo"), id = "dev-test")); idle()
        upstream.opened.single().first.onClosed(true); idle()
        handle.onText(frame("secrets.set", JSONObject().put("provider", "kilo").put("value", "kilo_unvalidated"))); idle()
        host.confirmations.single().second(true); idle()
        val validation = upstream.opened[1] // opened right at Allow; the session link retries after 1 s
        Thread.sleep(1_300); idle()
        assertEquals("session upstream reconnected separately", 3, upstream.opened.size)
        upstream.opened.forEach { it.first.onReady() }; idle()
        // Every non-validation link answers ok first; none of them may complete the key change.
        upstream.opened.filter { it !== validation }.forEach { it.first.onFrame(frame("keys.tested", JSONObject().put("provider", "kilo").put("ok", true), "srv")) }
        idle()
        assertTrue(host.saved.isEmpty())
        assertFalse(peer.types().contains("secrets.set") && peer.last("secrets.set").optBoolean("ok"))
        validation.first.onFrame(frame("keys.tested", JSONObject().put("provider", "kilo").put("ok", true), "srv")); idle()
        assertEquals("kilo_unvalidated", host.saved["kilo"])
        assertTrue(peer.last("secrets.set").getBoolean("ok"))
    }

    @Test
    fun `validation link ignores early replies, is closed on every exit and reports drops`() {
        val (peer, handle) = connect(GatewayScope.ALL)
        // A reply before our keys.test was sent never counts.
        handle.onText(frame("secrets.set", JSONObject().put("provider", "groq").put("value", "gsk_a"))); idle()
        host.confirmations.last().second(true); idle()
        upstream.listener().onFrame(frame("keys.tested", JSONObject().put("provider", "groq").put("ok", true), "srv")); idle()
        assertTrue(host.saved.isEmpty())
        // Dropped after ready: explicit failure.
        upstream.listener().onReady(); idle()
        upstream.listener().onClosed(false); idle()
        assertEquals("RUNTIME_DISCONNECTED", peer.last("secrets.set").getString("reason"))
        // Computer disconnects mid-validation: link closed, a late ok stores nothing.
        handle.onText(frame("secrets.set", JSONObject().put("provider", "groq").put("value", "gsk_b"))); idle()
        host.confirmations.last().second(true); idle()
        val index = upstream.opened.size - 1
        upstream.listener().onReady(); idle()
        handle.onClose(); idle()
        assertTrue(index in upstream.closed)
        upstream.listener().onFrame(frame("keys.tested", JSONObject().put("provider", "groq").put("ok", true), "srv")); idle()
        assertTrue(host.saved.isEmpty())
    }

    @Test
    fun `a wake for validation does not stop later frames from waking the runtime`() {
        host.ready = false
        val (peer, handle) = connect(GatewayScope.ALL)
        handle.onText(frame("secrets.set", JSONObject().put("provider", "groq").put("value", "gsk_fixture"))); idle()
        host.confirmations.single().second(true); idle()
        assertEquals(1, host.wakes)
        assertTrue("gateway.waking" in peer.types())
        host.ready = true
        Thread.sleep(1_200); idle()
        upstream.listener().onReady(); idle()
        upstream.listener().onFrame(frame("keys.tested", JSONObject().put("provider", "groq").put("ok", true), "srv")); idle()
        assertEquals("gsk_fixture", host.saved["groq"])
        host.ready = false
        handle.onText(frame("agents.list")); idle()
        assertEquals("the session's own wake still happens", 2, host.wakes)
    }

    @Test
    fun `validation waits for a sleeping runtime and fails explicitly if it never wakes`() {
        host.ready = false
        val (peer, handle) = connect(GatewayScope.ALL)
        handle.onText(frame("secrets.set", JSONObject().put("provider", "groq").put("value", "gsk_fixture"))); idle()
        host.confirmations.single().second(true); idle()
        assertEquals(1, host.wakes)
        assertTrue(upstream.opened.isEmpty())
        Thread.sleep(3_500); idle() // runtimeWaitMs = 3 s
        assertEquals("RUNTIME_UNAVAILABLE", peer.last("secrets.set").getString("reason"))
        assertTrue(host.saved.isEmpty())
    }

    @Test
    fun `config writes are stamped with the paired device as actor`() {
        val (_, handle) = connect(setOf(GatewayScope.ADMIN_CONFIG))
        handle.onText(frame("config.set", JSONObject().put("key", "browser.http_hosts").put("value_json", "[]").put("changed_by", "owner"))); idle()
        upstream.listener().onReady(); idle()
        assertEquals("device:MacBook", upstream.sent().single().getJSONObject("payload").getString("changed_by"))
    }

    @Test
    fun `an expired pairing stops receiving pushed events`() {
        var now = 1_000L
        val clockGateway = AdminGateway(GatewayScopePolicy.parse(sharedFile.readText()), InMemoryAdminTokenStore { now }.also { store = it },
            PairingManager(store, clock = { now }), host, upstream, executor, clock = { now })
        val peer = FakePeer()
        val token = store.issue("MacBook", setOf(GatewayScope.READ), 60_000).token
        val handle = clockGateway.open(clockGateway.authenticate("Bearer $token"), peer); idle()
        handle.onText(frame("agents.list")); idle()
        upstream.listener().onReady(); idle()
        now += 60_001
        runtimeReplies("approval.request", JSONObject().put("approvalId", "ap"))
        assertFalse("approval.request" in peer.types())
        assertEquals("TOKEN_REVOKED", peer.last("error").getString("reason"))
        assertEquals(AdminGateway.CLOSE_UNAUTHORIZED, peer.closedWith)
    }

    @Test
    fun `allowing a pairing after the computer disconnected issues nothing`() {
        val code = pairing.startPairing()!!.code
        val (peer, handle) = connect(null)
        pake(peer, handle, code)
        handle.onText(frame("gateway.pair", JSONObject().put("name", "MacBook"))); idle()
        handle.onClose(); idle()
        host.confirmations.single().second(true); idle()
        assertTrue(store.listActive().isEmpty())
    }

    @Test
    fun `denied key change sends nothing upstream and stores nothing`() {
        val (peer, handle) = connect(GatewayScope.ALL)
        handle.onText(frame("secrets.set", JSONObject().put("provider", "groq").put("value", "gsk_fixture"))); idle()
        host.confirmations.single().second(false); idle()
        assertEquals("DENIED", peer.last("secrets.set").getString("reason"))
        assertTrue(upstream.opened.isEmpty())
        assertTrue(host.saved.isEmpty())
    }

    @Test
    fun `failed validation stores nothing and never echoes the key`() {
        val (peer, handle) = connect(GatewayScope.ALL)
        val key = "gsk_fixture_key_echo"
        handle.onText(frame("secrets.set", JSONObject().put("provider", "groq").put("value", key))); idle()
        host.confirmations.single().second(true); idle()
        upstream.listener().onReady(); idle()
        runtimeReplies("keys.tested", JSONObject().put("provider", "groq").put("ok", false).put("error", "401 invalid key $key"))
        val reply = peer.last("secrets.set")
        assertEquals("VALIDATION_FAILED", reply.getString("reason"))
        assertTrue(host.saved.isEmpty())
        assertFalse(peer.raw().contains(key))
    }

    @Test
    fun `secrets need admin secrets scope and supported providers`() {
        val (peer, handle) = connect(setOf(GatewayScope.READ, GatewayScope.ADMIN_CONFIG))
        handle.onText(frame("secrets.set", JSONObject().put("provider", "groq").put("value", "k"))); idle()
        assertEquals("admin:secrets", peer.last("error.forbidden").getString("requiredScope"))
        handle.onText(frame("keys.test", JSONObject().put("provider", "groq").put("apiKey", "k").put("save", true))); idle()
        assertEquals("USE_SECRETS_SET", peer.last("error.forbidden").getString("reason"))
        assertTrue(host.confirmations.isEmpty())
        assertTrue(upstream.opened.isEmpty())
    }

    @Test
    fun `sleeping runtime is woken and queued frames flow once it is ready`() {
        host.ready = false
        val (peer, handle) = connect(setOf(GatewayScope.READ))
        handle.onText(frame("agents.list")); idle()
        assertEquals(1, host.wakes)
        assertTrue("gateway.waking" in peer.types())
        assertTrue(upstream.opened.isEmpty())
        host.ready = true
        Thread.sleep(1_200); idle()
        upstream.listener().onReady(); idle()
        assertEquals(listOf("agents.list"), upstream.sentTypes())
    }

    @Test
    fun `runtime that never wakes fails the request explicitly`() {
        host.ready = false
        val (peer, handle) = connect(setOf(GatewayScope.READ))
        handle.onText(frame("agents.list")); idle()
        Thread.sleep(3_500); idle()
        assertEquals("RUNTIME_UNAVAILABLE", peer.last("error").getString("reason"))
    }

    @Test
    fun `gateway status and devices answer without the runtime`() {
        val (peer, handle) = connect(setOf(GatewayScope.READ))
        handle.onText(frame("gateway.status")); idle()
        handle.onText(frame("gateway.devices")); idle()
        assertEquals("0.7.0", peer.last("gateway.status").getString("appVersion"))
        val devices = peer.last("gateway.devices").getJSONArray("devices")
        assertEquals(1, devices.length())
        assertFalse(devices.getJSONObject(0).toString().contains("tokenSha256"))
        assertTrue(upstream.opened.isEmpty())
    }

    @Test
    fun `unpair revokes this computer`() {
        val (peer, handle, token) = connect(setOf(GatewayScope.READ))
        handle.onText(frame("gateway.unpair")); idle(); idle()
        assertTrue(peer.last("gateway.unpair").getBoolean("ok"))
        assertNull(store.validate(token!!))
        assertNotNull(peer.closedWith)
    }
}
