package com.pocketagents.ui

import android.content.Context
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService

/** Connection state for a single provider API key. */
enum class KeyStatus { UNKNOWN, CONFIGURED, TESTING, CONNECTED, ERROR }

data class ProviderKeyState(
    val provider: String,
    val label: String,
    val status: KeyStatus = KeyStatus.UNKNOWN,
    val message: String = "",
)

data class KeySettingsUiState(
    val providers: List<ProviderKeyState> = listOf(
        ProviderKeyState("gemini", "Gemini API Key"),
        ProviderKeyState("groq", "Groq API Key"),
        ProviderKeyState("openrouter", "OpenRouter API Key"),
        ProviderKeyState("nvidia", "NVIDIA API Key"),
        ProviderKeyState("opencode", "OpenCode API Key"),
        ProviderKeyState("kilo", "Kilo API Key"),
    ),
)

/**
 * Bridge-backed provider key configuration.
 *
 * "Test & Save" first exercises `keys.test` (a one-token live probe) and only
 * persists with `secrets.set` after the probe succeeds, so an invalid key never
 * replaces a working one.
 */
class KeySettingsViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
) {
    private var _uiState = KeySettingsUiState()
    val uiState: KeySettingsUiState
        get() = _uiState

    private val observers = mutableListOf<(KeySettingsUiState) -> Unit>()
    private val configIo: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private val pendingKeys = mutableMapOf<String, String>()

    private val secretNames = mapOf(
        "gemini" to "gemini_api_key",
        "groq" to "groq_api_key",
        "openrouter" to "openrouter_api_key",
        "nvidia" to "nvidia_api_key",
        "opencode" to "opencode_api_key",
        "kilo" to "kilo_api_key",
    )

    fun observeState(listener: (KeySettingsUiState) -> Unit) {
        runOnMainThread {
            observers.add(listener)
            listener(_uiState)
        }
    }

    private fun updateSync(fn: (KeySettingsUiState) -> KeySettingsUiState) {
        _uiState = fn(_uiState)
        val snapshot = _uiState
        observers.forEach { it(snapshot) }
    }

    private fun setProvider(provider: String, status: KeyStatus, message: String = "") {
        updateSync { state ->
            state.copy(
                providers = state.providers.map {
                    if (it.provider == provider) it.copy(status = status, message = message) else it
                },
            )
        }
    }

    fun connect(lifecycleOwner: LifecycleOwner? = null) {
        lifecycleOwner?.lifecycle?.addObserver(object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) = disconnect()
        })
        val existing = transport
        if (existing != null) {
            runOnMainThread {
                wire(existing)
                existing.connect()
            }
            return
        }
        configIo.execute {
            val (port, token) = readBridgeConfig(context)
            runOnMainThread {
                val client = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                transport = client
                wire(client)
                client.connect()
            }
        }
    }

    private fun wire(client: BridgeTransport) {
        client.onReady = { runOnMainThread { client.send("keys.status", JSONObject()) } }
        client.onMessage = { type, payload, _ -> runOnMainThread { handleIncomingFrame(type, payload) } }
        client.onError = { _, _, _ -> }
        client.onDisconnected = { runOnMainThread { } }
    }

    fun disconnect() {
        transport?.disconnect()
        transport = null
        configIo.shutdown()
    }

    fun handleIncomingFrame(type: String, payload: JSONObject) {
        when (type) {
            "keys.status" -> {
                val array = payload.optJSONArray("providers") ?: return
                val configured = mutableSetOf<String>()
                for (i in 0 until array.length()) {
                    val row = array.optJSONObject(i) ?: continue
                    if (row.optBoolean("configured", false)) configured.add(row.optString("provider"))
                }
                updateSync { state ->
                    state.copy(
                        providers = state.providers.map {
                            if (configured.contains(it.provider) && it.status == KeyStatus.UNKNOWN) {
                                it.copy(status = KeyStatus.CONFIGURED, message = "configured")
                            } else it
                        },
                    )
                }
            }
            "keys.tested" -> {
                val provider = payload.optString("provider", "")
                if (provider.isEmpty()) return
                if (payload.optBoolean("ok", false)) {
                    val key = pendingKeys.remove(provider)
                    if (key != null) {
                        val name = secretNames[provider] ?: "${provider}_api_key"
                        transport?.send("secrets.set", JSONObject().put("name", name).put("value", key))
                    }
                    setProvider(provider, KeyStatus.CONNECTED, "Connected")
                } else {
                    pendingKeys.remove(provider)
                    setProvider(provider, KeyStatus.ERROR, payload.optString("error", "connection failed"))
                }
            }
            "secrets.set" -> {
                val name = payload.optString("name", "")
                val provider = secretNames.entries.firstOrNull { it.value == name }?.key ?: return
                if (payload.optBoolean("ok", false)) {
                    setProvider(provider, KeyStatus.CONNECTED, "Connected")
                }
            }
        }
    }

    fun testAndSave(provider: String, apiKey: String) {
        if (apiKey.isBlank()) {
            setProvider(provider, KeyStatus.ERROR, "enter a key first")
            return
        }
        pendingKeys[provider] = apiKey.trim()
        setProvider(provider, KeyStatus.TESTING, "testing…")
        transport?.send("keys.test", JSONObject().put("provider", provider).put("apiKey", apiKey.trim()))
    }

    companion object {
        @JvmStatic
        fun create(context: Context): KeySettingsViewModel = KeySettingsViewModel(null, context)

        @JvmStatic
        fun createForTest(transport: BridgeTransport): KeySettingsViewModel = KeySettingsViewModel(transport, null)
    }
}
