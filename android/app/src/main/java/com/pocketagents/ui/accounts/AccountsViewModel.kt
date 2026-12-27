package com.pocketagents.ui.accounts

import android.content.Context
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.security.AndroidGitCredentialStore
import com.pocketagents.security.GitCredentialStore
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.readBridgeConfig
import com.pocketagents.ui.runOnMainThread
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Settings › Connections & abilities › Git accounts (docs/git-integration-design.md §4, §8).
 *
 * Owns its own bridge session. On connect it restores Keystore git credentials into
 * runtime memory (`secrets.set`), attaches as a persister for refreshed tokens, and
 * lists accounts. Sign-in results are written to the Keystore by [GitCredentialSync]
 * when the runtime asks; the UI never receives a token back.
 *
 * State mutations happen on the main thread; Keystore I/O on [io].
 */
class AccountsViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
    store: GitCredentialStore?,
    private val io: Executor,
    private val clock: () -> Long,
) {
    private val _state = MutableStateFlow(AccountsUiState())
    val state: StateFlow<AccountsUiState> = _state.asStateFlow()
    private val sync: GitCredentialSync? = store?.let { GitCredentialSync(it, io) }
    private var generation = 0L
    private var connected = false

    private fun update(fn: (AccountsUiState) -> AccountsUiState) {
        _state.value = fn(_state.value)
    }

    fun connect() {
        val gen = ++generation
        update { it.copy(connection = "connecting") }
        val existing = transport
        if (existing != null && context == null) {
            val restore = runCatching { sync?.loadForRestore().orEmpty() }
            wire(existing, gen, restore.getOrDefault(emptyMap()), restore.isFailure)
            existing.connect()
            return
        }
        transport?.disconnect()
        transport = null
        io.execute {
            val (port, token) = readBridgeConfig(context)
            val restore = runCatching { sync?.loadForRestore().orEmpty() }
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                val client = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                transport = client
                wire(client, gen, restore.getOrDefault(emptyMap()), restore.isFailure)
                client.connect()
            }
        }
    }

    private fun wire(client: BridgeTransport, gen: Long, restore: Map<String, String>, restoreFailed: Boolean) {
        client.onReady = {
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                connected = true
                sync?.sendRestore(client, restore)
                sync?.attach(client)
                client.send("git.accounts.list", JSONObject())
                update {
                    it.copy(
                        connection = "connected",
                        error = if (restoreFailed) "Saved git accounts could not be read from secure storage." else it.error,
                    )
                }
            }
        }
        client.onMessage = { type, payload, _ ->
            // Keystore writes must not wait for the main thread.
            if (sync?.handleFrame(client, type, payload) != true) {
                runOnMainThread {
                    if (gen == generation) handleFrame(type, payload)
                }
            }
        }
        client.onError = { _, message, retryable ->
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                if (!retryable) {
                    connected = false
                    update { it.copy(connection = "disconnected", error = message.ifBlank { "Lost the connection to your agents" }, token = it.token.copy(submitting = false)) }
                }
            }
        }
        client.onDisconnected = {
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                connected = false
                update {
                    it.copy(
                        connection = "disconnected",
                        token = it.token.copy(submitting = false),
                        device = if (it.device.isActive) it.device.copy(phase = DevicePhase.ERROR, error = "Lost the connection to your agents. Start again.") else it.device,
                        removing = emptySet(),
                    )
                }
            }
        }
    }

    /** Visible for tests: apply one runtime frame. */
    fun handleFrame(type: String, payload: JSONObject) {
        update { AccountsReducer.reduce(it, type, payload, clock()) }
        if (type == "config.set" && payload.optString("key") == AccountsReducer.CLIENT_ID_KEY && payload.optBoolean("ok", false)) {
            transport?.send("git.accounts.list", JSONObject())
        }
    }

    fun startGithubSignIn() {
        val client = transport
        if (client == null || !connected) {
            update { it.copy(device = DeviceFlowUi(phase = DevicePhase.ERROR, error = "Your agents are starting. Try again in a moment.")) }
            return
        }
        update { it.copy(device = DeviceFlowUi(phase = DevicePhase.STARTING)) }
        client.send("git.github.deviceStart", JSONObject())
    }

    fun cancelGithubSignIn() {
        val flowId = _state.value.device.flowId
        if (_state.value.device.isActive) {
            transport?.send("git.github.deviceCancel", JSONObject().apply { if (flowId != null) put("flowId", flowId) })
        }
        update { it.copy(device = DeviceFlowUi()) }
    }

    /** GitHub PAT when [host] is null/github.com; otherwise a generic HTTPS host. */
    fun addToken(host: String?, username: String?, token: String, email: String? = null, testUrl: String? = null) {
        val client = transport
        val trimmed = token.trim()
        if (trimmed.isEmpty()) {
            update { it.copy(token = it.token.copy(error = "Paste a token first")) }
            return
        }
        if (client == null || !connected) {
            update { it.copy(token = it.token.copy(error = "Your agents are starting. Try again in a moment.")) }
            return
        }
        val requestId = UUID.randomUUID().toString()
        update { it.copy(token = TokenFormUi(submitting = true, requestId = requestId, host = host)) }
        val payload = JSONObject().put("token", trimmed).put("requestId", requestId)
        host?.trim()?.takeIf { it.isNotEmpty() }?.let { payload.put("host", it) }
        username?.trim()?.takeIf { it.isNotEmpty() }?.let { payload.put("username", it) }
        email?.trim()?.takeIf { it.isNotEmpty() }?.let { payload.put("email", it) }
        testUrl?.trim()?.takeIf { it.isNotEmpty() }?.let { payload.put("testUrl", it) }
        client.send("git.accounts.addToken", payload)
    }

    fun clearTokenResult() {
        update { it.copy(token = TokenFormUi()) }
    }

    fun disconnectAccount(host: String) {
        val client = transport
        if (client == null || !connected) {
            update { it.copy(error = "Your agents are starting. Try again in a moment.") }
            return
        }
        update { it.copy(removing = it.removing + host, error = null) }
        client.send("git.accounts.remove", JSONObject().put("host", host))
    }

    fun saveGithubClientId(clientId: String) {
        val client = transport ?: return
        update { it.copy(clientIdSaving = true, error = null) }
        client.send(
            "config.set",
            JSONObject()
                .put("key", AccountsReducer.CLIENT_ID_KEY)
                .put("value_json", JSONObject.quote(clientId.trim()))
                .put("changed_by", "settings-ui"),
        )
    }

    fun dismissError() {
        update { it.copy(error = null) }
    }

    fun disconnect() {
        ++generation
        connected = false
        transport?.disconnect()
        transport = null
    }

    companion object {
        private val sharedIo: ExecutorService by lazy { Executors.newSingleThreadExecutor { r -> Thread(r, "git-accounts-io").apply { isDaemon = true } } }

        fun create(context: Context): AccountsViewModel =
            AccountsViewModel(null, context.applicationContext, AndroidGitCredentialStore(context), sharedIo, System::currentTimeMillis)

        fun createForTest(
            transport: BridgeTransport,
            store: GitCredentialStore? = null,
            io: Executor = Executor { it.run() },
            clock: () -> Long = { 0L },
        ): AccountsViewModel = AccountsViewModel(transport, null, store, io, clock)
    }
}
