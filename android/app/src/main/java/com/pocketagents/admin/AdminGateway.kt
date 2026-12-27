package com.pocketagents.admin

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/** Socket-side handle for one connected computer (implemented in `bridge/`). */
interface GatewayPeer {
    fun send(text: String)
    fun close(code: Int, reason: String)
}

/** One loopback runtime-bridge connection owned by a gateway session. */
interface UpstreamLink {
    fun send(text: String)
    fun close()
}

interface UpstreamListener {
    fun onReady()
    fun onFrame(text: String)
    fun onClosed(beforeReady: Boolean)
}

fun interface UpstreamFactory {
    fun open(listener: UpstreamListener): UpstreamLink
}

/** An owner decision the phone must show (pairing, or a write-only secret change). */
data class ConfirmationRequest(
    val id: String,
    val kind: Kind,
    val deviceName: String,
    val detail: String,
    val scopes: Set<GatewayScope>,
) {
    enum class Kind(val wire: String) { PAIR("pair"), SET_PROVIDER_KEY("set_provider_key"), REMOVE_PROVIDER_KEY("remove_provider_key") }
}

/** Supervisor services the gateway needs. Implemented by the supervisor; faked in tests. */
interface GatewayHost {
    val appVersion: String

    /** SHA-256 hex of the gateway TLS certificate; the SPAKE2 AAD (PairingManager). */
    val certFingerprint: String
    fun remoteStatus(): JSONObject
    fun runtimeState(): String

    /** True when the runtime bridge is up and provider keys were restored (ACTIVE/IDLE). */
    fun runtimeReady(): Boolean
    fun wakeRuntime()
    fun requestConfirmation(request: ConfirmationRequest, onDecision: (Boolean) -> Unit)

    /** Native Keystore custody. Blocking I/O; called on the gateway executor, never main. */
    fun saveProviderKey(provider: String, key: String)
    fun removeProviderKey(provider: String)
    fun sessionsChanged()
}

/**
 * Admin Gateway core (docs/pa-cli-design.md §3.1, §3.3, §3.4): authenticates computers,
 * enforces the per-frame scope allowlist, answers gateway-only frames in the supervisor and
 * forwards everything else to the loopback runtime bridge over a per-session upstream.
 *
 * Transport-agnostic and single-threaded: every event runs on [executor], so the socket
 * server (bridge/AdminGatewayServer) and OkHttp callbacks never touch session state directly.
 * TLS and the Wi-Fi binding live in the transport; SPAKE2 pairing frames are handled here
 * ([handlePakeStart], [handlePakeConfirm], then [handlePair]).
 */
class AdminGateway(
    private val policy: GatewayScopePolicy,
    private val tokenStore: AdminTokenStore,
    val pairing: PairingManager,
    private val host: GatewayHost,
    private val upstreamFactory: UpstreamFactory,
    private val executor: ScheduledExecutorService,
    private val clock: () -> Long = System::currentTimeMillis,
    private val runtimeWaitMs: Long = 45_000,
    private val confirmTimeoutMs: Long = 120_000,
) {
    sealed class Auth {
        data class Device(val token: String, val device: PairedDevice) : Auth()
        data object Anonymous : Auth()
        data class Rejected(val reason: String) : Auth()
    }

    private val sessions = LinkedHashMap<String, Session>()

    /** Runs on the gateway thread; events after shutdown are dropped (their socket is gone). */
    private fun post(block: () -> Unit) {
        try { executor.execute(block) } catch (_: java.util.concurrent.RejectedExecutionException) { }
    }

    fun authenticate(authorizationHeader: String?): Auth {
        val header = authorizationHeader?.trim().orEmpty()
        if (header.isEmpty()) return Auth.Anonymous
        if (!header.startsWith("Bearer ", ignoreCase = true)) return Auth.Rejected("UNAUTHORIZED")
        val token = header.substring(7).trim()
        val device = tokenStore.validate(token) ?: return Auth.Rejected("UNAUTHORIZED")
        return Auth.Device(token, device)
    }

    fun open(auth: Auth, peer: GatewayPeer): GatewaySessionHandle {
        val session = Session(UUID.randomUUID().toString(), peer)
        post { start(session, auth) }
        return GatewaySessionHandle(
            onText = { text -> post { onInbound(session, text) } },
            onClose = { post { finish(session) } },
        )
    }

    /** Immediately closes every live session of a revoked device. */
    fun revokeDevice(deviceId: String): Boolean {
        val revoked = tokenStore.revoke(deviceId)
        post {
            sessions.values.filter { it.device?.id == deviceId }.forEach {
                sendFrame(it, "error", errorPayload(4010, "TOKEN_REVOKED", "This computer was unpaired on the phone.", null))
                it.peer.close(CLOSE_UNAUTHORIZED, "revoked")
                finish(it)
            }
        }
        return revoked
    }

    /** Closes every session (remote access turned off or TTL reached). */
    fun shutdown() {
        post {
            sessions.values.toList().forEach { it.peer.close(1001, "remote access off"); finish(it) }
        }
    }

    /** Snapshot for the phone UI/notification; safe from any thread via the executor. */
    fun connectedDeviceNames(): List<String> = synchronized(namesLock) { connectedNames.toList() }

    private val namesLock = Any()
    private var connectedNames: List<String> = emptyList()

    // ---------------------------------------------------------------- session lifecycle

    private fun start(session: Session, auth: Auth) {
        when (auth) {
            is Auth.Rejected -> {
                sendFrame(session, "error", errorPayload(4010, auth.reason, "Not paired, revoked or expired. Run `pa pair`.", null))
                session.peer.close(CLOSE_UNAUTHORIZED, "unauthorized")
                return
            }
            is Auth.Anonymous -> {
                sessions[session.id] = session
                sendFrame(session, "gateway.ready", JSONObject()
                    .put("paired", false)
                    .put("appVersion", host.appVersion)
                    .put("pairingOpen", pairing.activeCode() != null))
            }
            is Auth.Device -> {
                session.token = auth.token
                session.device = auth.device
                sessions[session.id] = session
                tokenStore.touch(auth.device.id)
                session.lastTouch = clock()
                sendFrame(session, "gateway.ready", JSONObject()
                    .put("paired", true)
                    .put("appVersion", host.appVersion)
                    .put("device", deviceJson(auth.device, current = true)))
            }
        }
        publishSessions()
    }

    private fun finish(session: Session) {
        if (session.closed) return
        session.closed = true
        session.pake = null
        session.pairTicket?.let { pairing.discard(it) }
        session.pairTicket = null
        session.retry?.cancel(false)
        session.upstream?.close()
        session.upstream = null
        session.queue.clear()
        session.pendingSecret?.let { p -> p.timeout?.cancel(false); p.retry?.cancel(false); p.link?.close() }
        session.pendingSecret = null
        sessions.remove(session.id)
        publishSessions()
    }

    private fun publishSessions() {
        synchronized(namesLock) { connectedNames = sessions.values.mapNotNull { it.device?.name } }
        host.sessionsChanged()
    }

    // ---------------------------------------------------------------- inbound

    private fun onInbound(session: Session, text: String) {
        if (session.closed) return
        if (text.length > MAX_FRAME_CHARS) {
            sendFrame(session, "error", errorPayload(4130, "FRAME_TOO_LARGE", "Frame exceeds ${MAX_FRAME_CHARS / 1024} KiB.", null))
            return
        }
        val frame = try { JSONObject(text) } catch (_: Exception) { null }
        val type = frame?.optString("type").orEmpty()
        val id = frame?.optString("id").orEmpty()
        if (frame == null || frame.optInt("v") != 1 || type.isEmpty() || id.isEmpty()) {
            sendFrame(session, "error", errorPayload(1004, "INVALID_ENVELOPE", "Expected {v:1,id,type,ts,payload}.", id.ifEmpty { null }))
            return
        }
        val payload = frame.optJSONObject("payload") ?: JSONObject()

        val token = session.token
        if (token == null) {
            when (type) {
                "gateway.pake.start" -> handlePakeStart(session, id, payload)
                "gateway.pake.confirm" -> handlePakeConfirm(session, id, payload)
                "gateway.pair" -> handlePair(session, id, payload)
                else -> forbidden(session, id, type, null, "NOT_PAIRED")
            }
            return
        }
        // Revocation and expiry apply to the very next frame.
        val device = tokenStore.validate(token)
        if (device == null) {
            sendFrame(session, "error", errorPayload(4010, "TOKEN_REVOKED", "This computer is no longer paired. Run `pa pair`.", id))
            session.peer.close(CLOSE_UNAUTHORIZED, "revoked")
            finish(session)
            return
        }
        session.device = device
        if (clock() - session.lastTouch > TOUCH_INTERVAL_MS) { tokenStore.touch(device.id); session.lastTouch = clock() }

        when (val decision = policy.inbound(type, payload, device.scopes)) {
            is GatewayScopePolicy.Inbound.Forbidden -> forbidden(session, id, type, decision.requiredScope, decision.reason)
            is GatewayScopePolicy.Inbound.GatewayHandled -> handleGatewayFrame(session, device, id, type, payload)
            GatewayScopePolicy.Inbound.Forward -> {
                policy.actorField(type)?.let { field ->
                    payload.put(field, "device:${device.name}")
                    frame.put("payload", payload)
                }
                forward(session, frame.toString())
            }
        }
    }

    private fun forbidden(session: Session, id: String, type: String, scope: GatewayScope?, reason: String) {
        val message = when {
            reason == "NOT_PAIRED" -> "Pair this computer first: `pa pair`."
            reason == "USE_SECRETS_SET" -> "Keys are write-only through `pa provider key set`."
            reason == "FORBIDDEN_FIELD" -> "$type cannot set that field from a computer (the app does not allow it either)."
            reason == "VALUE_NOT_ALLOWED" -> "$type: that value can only be changed on the phone."
            scope != null -> "$type needs the ${scope.wire} scope."
            else -> "$type is not available over the Admin Gateway."
        }
        sendFrame(session, "error.forbidden", JSONObject()
            .put("replyTo", id)
            .put("requestType", type)
            .put("reason", reason)
            .put("message", message)
            .apply { scope?.let { put("requiredScope", it.wire) } })
    }

    private fun handleGatewayFrame(session: Session, device: PairedDevice, id: String, type: String, payload: JSONObject) {
        when (type) {
            "gateway.status" -> sendFrame(session, "gateway.status", JSONObject()
                .put("replyTo", id)
                .put("appVersion", host.appVersion)
                .put("runtime", host.runtimeState())
                .put("remote", host.remoteStatus())
                .put("device", deviceJson(device, current = true))
                .put("sessions", sessions.size))
            "gateway.devices" -> sendFrame(session, "gateway.devices", JSONObject()
                .put("replyTo", id)
                .put("devices", JSONArray(tokenStore.listActive().map { deviceJson(it, current = it.id == device.id) })))
            "gateway.unpair" -> {
                val target = payload.optString("deviceId").ifBlank { device.id }
                if (target != device.id && GatewayScope.ADMIN_CONFIG !in device.scopes) {
                    forbidden(session, id, type, GatewayScope.ADMIN_CONFIG, "MISSING_SCOPE"); return
                }
                val ok = tokenStore.listActive().any { it.id == target }
                sendFrame(session, "gateway.unpair", JSONObject().put("replyTo", id).put("ok", ok).put("deviceId", target)
                    .apply { if (!ok) put("reason", "DEVICE_NOT_FOUND") })
                if (ok) revokeDevice(target)
            }
            "secrets.set" -> handleSecretSet(session, device, id, payload)
            "providers.remove" -> handleProviderRemove(session, device, id, payload)
        }
    }

    // ---------------------------------------------------------------- pairing

    /** SPAKE2 step 1 (`pa pair`): {pA} → {pB}. The code never crosses the socket. */
    private fun handlePakeStart(session: Session, id: String, payload: JSONObject) {
        fun reply(body: JSONObject) = sendFrame(session, "gateway.pake.start", body.put("replyTo", id))
        if (session.pairing || session.pairTicket != null) { reply(JSONObject().put("ok", false).put("reason", "PAIRING_IN_PROGRESS")); return }
        val clientMessage = decodeBase64(payload.optString("pA"))
        if (clientMessage == null) { reply(JSONObject().put("ok", false).put("reason", "INVALID_MESSAGE")); return }
        session.pake = null
        when (val begin = pairing.beginPake(clientMessage, host.certFingerprint)) {
            is PairingManager.PakeBegin.Started -> {
                session.pake = begin.exchange
                reply(JSONObject().put("ok", true).put("pB", base64(begin.serverMessage)))
            }
            is PairingManager.PakeBegin.Locked -> reply(JSONObject().put("ok", false).put("reason", "LOCKED").put("retryAfterMs", begin.retryAfterMs))
            PairingManager.PakeBegin.NotOpen -> reply(JSONObject().put("ok", false).put("reason", "PAIRING_NOT_OPEN"))
            PairingManager.PakeBegin.InvalidMessage -> reply(JSONObject().put("ok", false).put("reason", "INVALID_MESSAGE"))
        }
    }

    /** SPAKE2 step 2: {cA} → {cB}. A wrong cA is one attempt against the lockout. */
    private fun handlePakeConfirm(session: Session, id: String, payload: JSONObject) {
        fun reply(body: JSONObject) = sendFrame(session, "gateway.pake.confirm", body.put("replyTo", id))
        val exchange = session.pake
        if (exchange == null) { reply(JSONObject().put("ok", false).put("reason", "PAKE_NOT_STARTED")); return }
        session.pake = null // one confirmation per exchange
        val confirmation = decodeBase64(payload.optString("cA")) ?: ByteArray(0)
        when (val check = pairing.confirmPake(exchange, confirmation)) {
            is PairingManager.CodeCheck.Accepted -> {
                session.pairTicket = check.ticket
                reply(JSONObject().put("ok", true).put("cB", base64(exchange.serverConfirmation)))
            }
            is PairingManager.CodeCheck.Invalid -> reply(JSONObject().put("ok", false).put("reason", "INVALID_CODE").put("attemptsLeft", check.attemptsLeft))
            is PairingManager.CodeCheck.Locked -> reply(JSONObject().put("ok", false).put("reason", "LOCKED").put("retryAfterMs", check.retryAfterMs))
            PairingManager.CodeCheck.NotOpen -> reply(JSONObject().put("ok", false).put("reason", "PAIRING_NOT_OPEN"))
        }
    }

    /** Step 3: after a confirmed SPAKE2 exchange on this socket, ask the owner, then issue a token. */
    private fun handlePair(session: Session, id: String, payload: JSONObject) {
        if (session.pairing) { sendFrame(session, "gateway.pair", JSONObject().put("replyTo", id).put("ok", false).put("reason", "PAIRING_IN_PROGRESS")); return }
        val ticket = session.pairTicket
        if (ticket == null) {
            // C1's plaintext {code} is no longer accepted on any transport.
            sendFrame(session, "gateway.pair", JSONObject().put("replyTo", id).put("ok", false).put("reason", "PAKE_REQUIRED")
                .put("message", "Update pa: pairing now uses SPAKE2 (`npm i -g @pocketagents/cli`)."))
            return
        }
        val name = AdminTokenStore.sanitizeName(payload.optString("name"))
        val requested = payload.optJSONArray("scopes")?.let { arr -> GatewayScope.parseAll((0 until arr.length()).map { arr.optString(it) }) }
            ?: GatewayScope.ALL
        if (requested.isEmpty()) { sendFrame(session, "gateway.pair", JSONObject().put("replyTo", id).put("ok", false).put("reason", "INVALID_SCOPES")); return }
        session.pairTicket = null
        session.pairing = true
        sendFrame(session, "gateway.pair.pending", JSONObject().put("replyTo", id).put("message", "Confirm on the phone."))
        confirm(ConfirmationRequest(UUID.randomUUID().toString(), ConfirmationRequest.Kind.PAIR, name,
            "Allow $name to manage PocketAgents?", requested)) { allowed ->
            session.pairing = false
            if (session.closed) {
                // `pa pair` went away while the dialog was open: nobody could receive a token.
                pairing.discard(ticket)
                return@confirm
            }
            if (!allowed) {
                pairing.discard(ticket)
                sendFrame(session, "gateway.pair", JSONObject().put("replyTo", id).put("ok", false).put("reason", "DENIED"))
                return@confirm
            }
            val issued = pairing.complete(ticket, name, requested)
            if (issued == null) {
                sendFrame(session, "gateway.pair", JSONObject().put("replyTo", id).put("ok", false).put("reason", "PAIRING_FAILED"))
                return@confirm
            }
            // The plaintext token leaves the phone exactly once, on this TLS socket.
            sendFrame(session, "gateway.pair", JSONObject().put("replyTo", id).put("ok", true)
                .put("token", issued.token).put("device", deviceJson(issued.device, current = true)))
            publishSessions()
        }
    }

    private fun base64(bytes: ByteArray): String = java.util.Base64.getEncoder().encodeToString(bytes)

    private fun decodeBase64(text: String): ByteArray? =
        if (text.isEmpty() || text.length > 512) null else try { java.util.Base64.getDecoder().decode(text) } catch (_: IllegalArgumentException) { null }

    // ---------------------------------------------------------------- secrets (write-only)

    private fun handleSecretSet(session: Session, device: PairedDevice, id: String, payload: JSONObject) {
        val provider = payload.optString("provider").ifBlank { payload.optString("name").removeSuffix("_api_key") }
        val value = payload.optString("value")
        fun fail(reason: String, message: String) =
            sendFrame(session, "secrets.set", JSONObject().put("replyTo", id).put("ok", false).put("provider", provider).put("reason", reason).put("message", message))
        if (provider !in SUPPORTED_PROVIDERS) { fail("UNSUPPORTED_PROVIDER", "Supported: ${SUPPORTED_PROVIDERS.joinToString(", ")}."); return }
        if (value.isBlank() || value.toByteArray(Charsets.UTF_8).size > MAX_KEY_BYTES) { fail("INVALID_KEY", "The key is empty or too long."); return }
        if (session.pendingSecret != null) { fail("BUSY", "Another key change is waiting for the phone."); return }
        val pending = PendingSecret(id, provider, value.trim())
        session.pendingSecret = pending
        sendFrame(session, "secrets.set.pending", JSONObject().put("replyTo", id).put("provider", provider).put("message", "Confirm on the phone."))
        confirm(ConfirmationRequest(UUID.randomUUID().toString(), ConfirmationRequest.Kind.SET_PROVIDER_KEY, device.name,
            "Allow ${device.name} to set the ${providerLabel(provider)} API key?", device.scopes)) { allowed ->
            if (session.pendingSecret !== pending) return@confirm
            if (!allowed) {
                session.pendingSecret = null
                fail("DENIED", "Declined on the phone.")
                return@confirm
            }
            // Same path as Settings › Models: the runtime validates the key with a real
            // provider call (keys.test save=true) before native Keystore custody.
            pending.deadline = clock() + runtimeWaitMs
            pending.timeout = executor.schedule({
                finishSecret(session, pending, ok = false, reason = "TIMEOUT", message = "The provider did not answer the validation in time.")
            }, runtimeWaitMs + 30_000, TimeUnit.MILLISECONDS)
            startValidation(session, pending)
        }
    }

    /**
     * Validates a key on its **own** loopback bridge connection: the runtime answers
     * `keys.test` only on the requesting socket, so no device-initiated `keys.test` (or any
     * other frame on the session's upstream) can ever be taken for this result.
     */
    private fun startValidation(session: Session, pending: PendingSecret) {
        if (session.pendingSecret !== pending || session.closed) return
        pending.retry = null
        val deadline = pending.deadline
        fun retryOrFail() {
            if (clock() < deadline) {
                pending.retry = executor.schedule({ startValidation(session, pending) }, RETRY_MS, TimeUnit.MILLISECONDS)
            } else finishSecret(session, pending, ok = false, reason = "RUNTIME_UNAVAILABLE",
                message = "The runtime did not wake to validate the key (state ${host.runtimeState()}).")
        }
        if (!host.runtimeReady()) {
            // Own flag: the session upstream's wakeSent must not be left set by validation.
            if (!pending.wakeSent) {
                pending.wakeSent = true
                sendFrame(session, "gateway.waking", JSONObject().put("runtime", host.runtimeState()))
                host.wakeRuntime()
            }
            retryOrFail()
            return
        }
        var link: UpstreamLink? = null
        var ready = false
        var sent = false
        link = upstreamFactory.open(object : UpstreamListener {
            override fun onReady() = post {
                if (pending.link !== link || session.pendingSecret !== pending) return@post
                ready = true
                link?.send(frame("keys.test", JSONObject().put("provider", pending.provider).put("apiKey", pending.value).put("save", true)).toString())
                sent = true
            }
            override fun onFrame(text: String) = post {
                if (pending.link !== link || session.pendingSecret !== pending) return@post
                val reply = try { JSONObject(text) } catch (_: Exception) { return@post }
                val payload = reply.optJSONObject("payload") ?: JSONObject()
                when (reply.optString("type")) {
                    "ping" -> link?.send(frame("pong", payload).toString())
                    // Only an answer to the keys.test this link actually sent counts.
                    "keys.tested" -> if (sent && payload.optString("provider") == pending.provider) completeSecret(session, pending, payload)
                }
            }
            override fun onClosed(beforeReady: Boolean) = post {
                if (pending.link !== link || session.pendingSecret !== pending) return@post
                pending.link = null
                if (!ready) retryOrFail()
                else finishSecret(session, pending, ok = false, reason = "RUNTIME_DISCONNECTED", message = "The runtime stopped before the key was validated.")
            }
        })
        pending.link = link
    }

    private fun completeSecret(session: Session, pending: PendingSecret, payload: JSONObject) {
        if (!payload.optBoolean("ok", false)) {
            finishSecret(session, pending, ok = false, reason = "VALIDATION_FAILED", message = scrub(payload.optString("error", "Validation failed"), pending.value))
            return
        }
        try {
            host.saveProviderKey(pending.provider, pending.value)
            finishSecret(session, pending, ok = true, reason = null, message = null)
        } catch (_: Exception) {
            finishSecret(session, pending, ok = false, reason = "SECURE_STORAGE_FAILED", message = "Key validated but secure storage failed. Retry.")
        }
    }

    /** Ends a key change exactly once: closes its validation link and answers the computer. */
    private fun finishSecret(session: Session, pending: PendingSecret, ok: Boolean, reason: String?, message: String?) {
        if (session.pendingSecret !== pending) return
        session.pendingSecret = null
        pending.timeout?.cancel(false)
        pending.retry?.cancel(false)
        pending.link?.close()
        pending.link = null
        val reply = JSONObject().put("replyTo", pending.requestId).put("provider", pending.provider).put("ok", ok)
        if (ok) reply.put("saved", true) else reply.put("reason", reason).put("message", message)
        sendFrame(session, "secrets.set", reply)
    }

    private fun handleProviderRemove(session: Session, device: PairedDevice, id: String, payload: JSONObject) {
        val provider = payload.optString("provider")
        val reply = JSONObject().put("replyTo", id).put("provider", provider)
        if (provider !in SUPPORTED_PROVIDERS) {
            sendFrame(session, "providers.remove", reply.put("ok", false).put("reason", "UNSUPPORTED_PROVIDER")); return
        }
        confirm(ConfirmationRequest(UUID.randomUUID().toString(), ConfirmationRequest.Kind.REMOVE_PROVIDER_KEY, device.name,
            "Allow ${device.name} to remove the ${providerLabel(provider)} API key?", device.scopes)) { allowed ->
            if (!allowed) { sendFrame(session, "providers.remove", reply.put("ok", false).put("reason", "DENIED")); return@confirm }
            try {
                host.removeProviderKey(provider)
            } catch (_: Exception) {
                sendFrame(session, "providers.remove", reply.put("ok", false).put("reason", "SECURE_STORAGE_FAILED")); return@confirm
            }
            // Clear the runtime-memory copy too when the runtime is up; asleep, nothing to clear.
            if (session.upstreamReady) session.upstream?.send(frame("secrets.set", JSONObject().put("name", "${provider}_api_key").put("value", "")).toString())
            sendFrame(session, "providers.remove", reply.put("ok", true))
        }
    }

    private fun confirm(request: ConfirmationRequest, onDecision: (Boolean) -> Unit) {
        val decided = java.util.concurrent.atomic.AtomicBoolean(false)
        val timeout = executor.schedule({ if (decided.compareAndSet(false, true)) onDecision(false) }, confirmTimeoutMs, TimeUnit.MILLISECONDS)
        host.requestConfirmation(request) { allowed ->
            post { if (decided.compareAndSet(false, true)) { timeout.cancel(false); onDecision(allowed) } }
        }
    }

    // ---------------------------------------------------------------- upstream (runtime bridge)

    private fun forward(session: Session, text: String) {
        if (session.upstreamReady) { session.upstream?.send(text); return }
        if (session.queue.size >= MAX_QUEUED_FRAMES) {
            sendFrame(session, "error", errorPayload(4290, "QUEUE_FULL", "Too many requests while the runtime wakes.", null)); return
        }
        session.queue.addLast(text)
        if (session.upstream == null && session.retry == null) {
            session.connectDeadline = clock() + runtimeWaitMs
            connectUpstream(session)
        }
    }

    private fun connectUpstream(session: Session) {
        session.retry = null
        if (session.closed) return
        if (!host.runtimeReady()) {
            if (!session.wakeSent) {
                session.wakeSent = true
                sendFrame(session, "gateway.waking", JSONObject().put("runtime", host.runtimeState()))
                host.wakeRuntime()
            }
            retryOrFail(session)
            return
        }
        var opened: UpstreamLink? = null
        val listener = object : UpstreamListener {
            override fun onReady() = post {
                if (session.closed || session.upstream == null || session.upstream !== opened) return@post
                session.upstreamReady = true
                session.wakeSent = false
                while (session.queue.isNotEmpty()) session.upstream?.send(session.queue.removeFirst())
            }
            override fun onFrame(text: String) = post { if (session.upstream === opened) onUpstream(session, text) }
            override fun onClosed(beforeReady: Boolean) = post {
                if (session.closed || session.upstream !== opened) return@post
                session.upstream = null
                val wasReady = session.upstreamReady
                session.upstreamReady = false
                if (wasReady) {
                    sendFrame(session, "error", errorPayload(5031, "RUNTIME_DISCONNECTED", "The runtime connection dropped.", null))
                } else retryOrFail(session)
            }
        }
        opened = upstreamFactory.open(listener)
        session.upstream = opened
    }

    private fun retryOrFail(session: Session) {
        if (clock() < session.connectDeadline) {
            session.retry = executor.schedule({ connectUpstream(session) }, RETRY_MS, TimeUnit.MILLISECONDS)
            return
        }
        session.queue.clear()
        session.wakeSent = false
        sendFrame(session, "error", errorPayload(5030, "RUNTIME_UNAVAILABLE",
            "The runtime did not wake (state ${host.runtimeState()}). Open PocketAgents or run `pa doctor`.", null))
    }

    private fun onUpstream(session: Session, text: String) {
        if (session.closed) return
        val frame = try { JSONObject(text) } catch (_: Exception) { return }
        val type = frame.optString("type")
        val payload = frame.optJSONObject("payload") ?: JSONObject()
        when (type) {
            "ready", "pong" -> return
            "ping" -> { session.upstream?.send(frame("pong", payload).toString()); return }
        }
        deliver(session, type, text)
    }

    private fun deliver(session: Session, type: String, text: String) {
        val device = session.device ?: return
        // Expiry also applies to events pushed to an idle computer.
        if (!device.isActive(clock())) {
            sendFrame(session, "error", errorPayload(4010, "TOKEN_REVOKED", "This computer's pairing expired. Run `pa pair`.", null))
            session.peer.close(CLOSE_UNAUTHORIZED, "expired")
            finish(session)
            return
        }
        val scopes = device.scopes
        if (!policy.outboundAllowed(type, scopes)) return
        session.peer.send(text)
    }

    // ---------------------------------------------------------------- helpers

    private fun sendFrame(session: Session, type: String, payload: JSONObject) {
        session.peer.send(frame(type, payload).toString())
    }

    private fun deviceJson(device: PairedDevice, current: Boolean): JSONObject = JSONObject()
        .put("id", device.id)
        .put("name", device.name)
        .put("scopes", JSONArray(device.scopes.map { it.wire }.sorted()))
        .put("createdAt", device.createdAt)
        .put("expiresAt", device.expiresAt)
        .put("lastSeenAt", device.lastSeenAt ?: JSONObject.NULL)
        .put("current", current)

    private class PendingSecret(val requestId: String, val provider: String, val value: String) {
        var deadline = 0L
        var timeout: ScheduledFuture<*>? = null
        var retry: ScheduledFuture<*>? = null
        /** Dedicated validation connection (never the session's shared upstream). */
        var link: UpstreamLink? = null
        var wakeSent = false
    }

    private class Session(val id: String, val peer: GatewayPeer) {
        var token: String? = null
        var device: PairedDevice? = null
        var lastTouch = 0L
        var upstream: UpstreamLink? = null
        var upstreamReady = false
        val queue = ArrayDeque<String>()
        var retry: ScheduledFuture<*>? = null
        var connectDeadline = 0L
        var wakeSent = false
        var pendingSecret: PendingSecret? = null
        var pairing = false
        var pake: PairingManager.PakeExchange? = null
        var pairTicket: PairingManager.Ticket? = null
        var closed = false
    }

    companion object {
        const val CLOSE_UNAUTHORIZED = 4001
        const val MAX_FRAME_CHARS = 1024 * 1024
        const val MAX_QUEUED_FRAMES = 64
        const val MAX_KEY_BYTES = 4096
        private const val RETRY_MS = 1_000L
        private const val TOUCH_INTERVAL_MS = 60_000L
        val SUPPORTED_PROVIDERS = setOf("opencode", "kilo", "gemini", "nvidia", "groq", "openrouter")

        fun providerLabel(provider: String): String = when (provider) {
            "opencode" -> "OpenCode Zen"
            "kilo" -> "Kilo"
            "gemini" -> "Gemini"
            "nvidia" -> "NVIDIA"
            "groq" -> "Groq"
            "openrouter" -> "OpenRouter"
            else -> provider
        }

        fun frame(type: String, payload: JSONObject): JSONObject = JSONObject()
            .put("v", 1)
            .put("id", UUID.randomUUID().toString())
            .put("type", type)
            .put("ts", System.currentTimeMillis())
            .put("payload", payload)

        fun errorPayload(code: Int, reason: String, message: String, replyTo: String?): JSONObject = JSONObject()
            .put("code", code)
            .put("reason", reason)
            .put("message", message)
            .put("retryable", false)
            .apply { replyTo?.let { put("replyTo", it) } }

        /** Never echo a submitted key back, even inside a provider error message. */
        fun scrub(message: String, secret: String): String =
            if (secret.length >= 4) message.replace(secret, "[redacted]") else message
    }
}

/** Socket callbacks for one session, created by [AdminGateway.open]. */
class GatewaySessionHandle(val onText: (String) -> Unit, val onClose: () -> Unit)
