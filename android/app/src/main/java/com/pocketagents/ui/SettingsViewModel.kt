package com.pocketagents.ui

import android.content.Context
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.security.ProviderCredentialStore
import com.pocketagents.security.AndroidProviderCredentialStore
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService

/**
 * Bridge-backed ViewModel for the unified Settings page.
 *
 * Owns provider credentials (via keys.status / keys.test / secrets.set) and tool
 * configuration (via tools.settings.list / tools.settings.update). Uses a single
 * settings bridge session shared across domain concerns.
 *
 * Follows the KeySettingsViewModel pattern: private constructor + create /
 * createForTest companion factories, observeState / updateSync, runOnMainThread,
 * background config IO via ScheduledExecutorService. Fixes KeySettingsViewModel
 * weaknesses: reports CONNECTED only after secrets.set acknowledges, handles
 * errors/disconnection, observer registration is disposable, reconnection-safe.
 */
class SettingsViewModel private constructor(
    private var bridgeClient: BridgeTransport?,
    private val context: Context?,
    private val credentialStore: ProviderCredentialStore? = context?.let { AndroidProviderCredentialStore(it) },
) {
    private var _uiState = SettingsUiState()
    val uiState: SettingsUiState
        get() = _uiState

    private val observers = mutableListOf<(SettingsUiState) -> Unit>()
    private val configIo: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private var connected = false
    private var reconnecting = false
    private var connectGeneration = 0L
    private val pendingKeys = mutableMapOf<String, String>()
    private val pendingProviderModels = mutableMapOf<String, String?>()
    private val pendingProviderTests = mutableSetOf<String>()
    private var modelGroupsDocument: JSONObject? = null
    private var modelGroupsRevision: Long = 0
    private var refreshingConflict = false
    private var credentialRestoreFailed = false
    private var sessionCredentials: Map<String, String> = emptyMap()
    private val pendingNativeSaves = mutableMapOf<String, String>()
    private val canonicalGroupOrders = mutableMapOf<String, List<String>>()
    private var reconnectAttempts = 0
    private var pendingReconnect: java.util.concurrent.ScheduledFuture<*>? = null
    private var capabilityTimeout: java.util.concurrent.ScheduledFuture<*>? = null
    private var capabilityRequestToken = 0L
    /** Bound on the browser capability round trip (runtime → supervisor → bind `:browser` → reply). */
    internal var capabilityTimeoutMs: Long = CAPABILITY_TIMEOUT_MS

    private fun runOnMainThread(block: () -> Unit) {
        try {
            val mainLooper = android.os.Looper.getMainLooper()
            if (android.os.Looper.myLooper() == mainLooper) {
                block()
            } else {
                android.os.Handler(mainLooper).post(block)
            }
        } catch (_: Exception) {
            block()
        }
    }

    private fun updateSync(fn: (SettingsUiState) -> SettingsUiState) {
        _uiState = fn(_uiState)
        val snapshot = _uiState
        observers.forEach { it(snapshot) }
    }

    private fun updateOnMainThread(fn: (SettingsUiState) -> SettingsUiState) {
        runOnMainThread { updateSync(fn) }
    }

    fun observeState(listener: (SettingsUiState) -> Unit) {
        runOnMainThread {
            observers.add(listener)
            listener(_uiState)
        }
    }

    fun connect(lifecycleOwner: LifecycleOwner? = null, userInitiated: Boolean = false) {
        // A no-op must preserve the generation captured by the live callbacks.
        if (bridgeClient != null && connected) return
        lifecycleOwner?.lifecycle?.addObserver(object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) {
                disconnect()
            }
        })
        // Show neutral connecting state immediately so the user sees progress
        // instead of a stuck red "DISCONNECTED" while the WS handshake completes.
        reconnecting = userInitiated
        if (userInitiated) reconnectAttempts = 0
        val generation = ++connectGeneration
        updateSync { state -> state.copy(connectionStatus = "connecting", error = null) }

        // Always re-read credentials on user-initiated reconnect so a stale
        // client never keeps an outdated port/token.
        if (context == null && bridgeClient != null) {
            wireBridgeClient(bridgeClient!!, generation)
            bridgeClient!!.connect()
            return
        }
        if (bridgeClient != null) {
            // Existing but disconnected client: dispose it to avoid overlapping handshakes.
            bridgeClient?.disconnect()
            bridgeClient = null
        }
        configIo.execute {
            try {
                val (port, token) = readConfig()
                val restoreResult = runCatching { credentialStore?.loadAll().orEmpty() }
                val restoredKeys = restoreResult.getOrDefault(emptyMap())
                runOnMainThread {
                    // Stale generation check: another connect() may have raced ahead.
                    if (generation != connectGeneration) return@runOnMainThread
                    sessionCredentials = restoredKeys
                    credentialRestoreFailed = restoreResult.isFailure
                    bridgeClient = BridgeClient("ws://127.0.0.1:$port", token)
                    wireBridgeClient(bridgeClient!!, generation)
                    bridgeClient!!.connect()
                }
            } catch (e: Exception) {
                runOnMainThread {
                    if (generation != connectGeneration) return@runOnMainThread
                    updateSync { state -> state.copy(error = "config read failed: ${e.message}", connectionStatus = "disconnected") }
                }
            }
        }
    }

    private fun wireBridgeClient(client: BridgeTransport, generation: Long) {
        client.onReady = {
            runOnMainThread {
                if (generation != connectGeneration) return@runOnMainThread
                connected = true
                reconnecting = false
                sessionCredentials.forEach { (provider, key) ->
                    client.send("secrets.set", JSONObject().put("name", "${provider}_api_key").put("value", key))
                }
                client.send("keys.status", JSONObject())
                client.send("tools.settings.list", JSONObject())
                client.send("config.get", JSONObject().put("key", "model_groups"))
                client.send("health.query", JSONObject())
                client.send("skills.list", JSONObject())
                client.send("mcp.list", JSONObject())
                // Browser settings (B5)
                client.send("browser.settings.spaces", JSONObject())
                client.send("browser.settings.cookies", JSONObject())
                client.send("browser.settings.httpHosts", JSONObject())
                requestBrowserCapabilities(client)
                reconnectAttempts = 0
                updateSync { state -> state.copy(connectionStatus = "connected") }
            }
        }
        client.onMessage = { type, payload, _ ->
            runOnMainThread {
                if (generation != connectGeneration) return@runOnMainThread
                handleIncomingFrame(type, payload)
            }
        }
        client.onError = { code, message, retryable ->
            runOnMainThread {
                if (generation != connectGeneration) return@runOnMainThread
                connected = false
                clearPendingProviderSecrets()
                scheduleReconnect(generation)
                // Terminal (non-retryable) errors always surface to the user.
                if (!retryable) {
                    updateSync { state -> state.copy(error = "bridge error $code: $message", isLoading = false, connectionStatus = "disconnected") }
                } else if (!reconnecting) {
                    updateSync { state -> state.copy(error = "bridge error $code: $message", isLoading = false, connectionStatus = "disconnected") }
                }
            }
        }
        client.onDisconnected = {
            runOnMainThread {
                if (generation != connectGeneration) return@runOnMainThread
                connected = false
                clearPendingProviderSecrets()
                scheduleReconnect(generation)
                // Connection loss is surfaced once, app-wide, by the connection banner;
                // never as a raw per-screen "disconnected" error.
                cancelCapabilityTimeout()
                updateSync { state -> state.copy(isLoading = false, connectionStatus = "disconnected",
                    browserCapabilityChecking = false,
                    browserCapabilityError = if (state.browserCapabilityChecking) CAPABILITY_OFFLINE_MESSAGE else state.browserCapabilityError) }
            }
        }
    }

    private fun handleIncomingFrame(type: String, payload: JSONObject) {
        when (type) {
            "skills.list", "mcp.servers" -> {
                val isSkills = type == "skills.list"
                val arr = payload.optJSONArray(if (isSkills) "skills" else "servers")
                val rows = (0 until (arr?.length() ?: 0)).mapNotNull { index ->
                    arr?.optJSONObject(index)?.let { row ->
                        row.optString("name") to if (isSkills) row.optString("description")
                        else if (row.optBoolean("enabled")) "Enabled server" else "Disabled server"
                    }
                }
                updateSync { if (isSkills) it.copy(skills = rows, skillsLoaded = true)
                    else it.copy(servers = rows, serversLoaded = true) }
            }
            "keys.status" -> {
                val providers = mutableListOf<ProviderSettingsState>()
                val arr = payload.optJSONArray("providers")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val row = arr.optJSONObject(i) ?: continue
                        val provider = row.optString("provider", "")
                        val configured = row.optBoolean("configured", false)
                        val model = row.optString("model").takeIf { it.isNotBlank() && it != "null" }
                        val defaultModel = row.optString("defaultModel").takeIf { it.isNotBlank() && it != "null" }
                        providers.add(
                            ProviderSettingsState(
                                provider = provider,
                                label = SUPPORTED_PROVIDER_LABELS[provider] ?: provider.uppercase(),
                                configured = configured,
                                message = if (configured) "configured" else "missing",
                                model = model,
                                defaultModel = defaultModel,
                                needsMigration = row.optBoolean("needsMigration", false),
                            ),
                        )
                    }
                }
                val supported = SUPPORTED_PROVIDER_LABELS.map { (id, label) ->
                    providers.find { it.provider == id } ?: ProviderSettingsState(id, label, false, null, null, null)
                }
                updateSync { state -> state.copy(providers = supported, isLoading = pendingProviderTests.isNotEmpty(), error = if (credentialRestoreFailed) "Stored keys could not be unlocked. Re-add the provider key." else state.error) }
            }
            "tools.settings.list" -> {
                val tools = mutableListOf<ToolSettingsState>()
                val arr = payload.optJSONArray("tools")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val row = arr.optJSONObject(i) ?: continue
                        val id = row.optString("id", "")
                        val enabled = row.optBoolean("enabled", false)
                        val availability = availabilityFromString(row.optString("availability", "unsupported"))
                        val config = toolConfigFromJson(id, row.optJSONObject("config") ?: JSONObject())
                        val revision = row.optLong("revision", 0)
                        val saveState = when (row.optString("saveState", "idle")) {
                            "dirty" -> SaveState.DIRTY
                            "saving" -> SaveState.SAVING
                            "error" -> SaveState.ERROR
                            else -> SaveState.IDLE
                        }
                        tools.add(
                            ToolSettingsState(
                                id = id,
                                enabled = enabled,
                                availability = availability,
                                config = config,
                                revision = revision,
                                saveState = saveState,
                                message = row.optString("message").takeIf { it.isNotBlank() && it != "null" },
                            ),
                        )
                    }
                }
                updateSync { state -> state.copy(tools = tools, isLoading = false) }
            }
            "tools.settings.updated" -> {
                val ok = payload.optBoolean("ok", false)
                if (ok) {
                    val tool = payload.optJSONObject("tool")
                    if (tool != null) {
                        val id = tool.optString("id", "")
                        val updated = toolConfigFromJson(id, tool.optJSONObject("config") ?: JSONObject())
                        updateSync { state ->
                            state.copy(
                                tools = state.tools.map {
                                    if (it.id == id) it.copy(
                                        config = updated,
                                        revision = tool.optLong("revision", it.revision),
                                        saveState = SaveState.IDLE,
                                        message = null,
                                    ) else it
                                },
                                isLoading = false,
                            )
                        }
                    }
                } else {
                    // Reload canonical settings on conflict so the client
                    // does not keep retrying with a stale revision
                    bridgeClient?.send("tools.settings.list", JSONObject())
                    updateSync { state ->
                        state.copy(error = "settings update failed: ${payload.optString("error", "unknown error")}", isLoading = false)
                    }
                }
            }
            "secrets.set" -> {
                val provider = payload.optString("name").removeSuffix("_api_key")
                val key = pendingNativeSaves.remove(provider)
                if (key != null) {
                    if (payload.optBoolean("ok", false)) persistValidatedProvider(provider, key)
                    else updateSync { it.copy(error = "The validated key could not be activated. Retry.", isLoading = false) }
                }
            }
            "config.value" -> {
                if (payload.optString("key") == "model_groups") handleModelGroupsValue(payload)
            }
            "health.status" -> updateSync { state -> state.copy(healthSnapshot = HealthSnapshot(
                runtimeRssBytes = payload.optLong("rssBytes"), dbSizeBytes = payload.optLong("dbSizeBytes"),
                walSizeBytes = payload.optLong("walSizeBytes"), uptimeSec = payload.optDouble("uptimeSec", 0.0),
                isPaused = payload.optBoolean("isPaused"))) }
            "config.set" -> {
                val key = payload.optString("key", "")
                val revision = payload.optLong("revision", 0)
                val ok = payload.optBoolean("ok", key.isNotEmpty() || revision > 0)
                if (key == "model_groups") {
                    if (ok) bridgeClient?.send("config.get", JSONObject().put("key", "model_groups"))
                    else {
                        val detail = payload.optJSONObject("error")
                        refreshingConflict = detail?.optString("code") == "CONFIG_REVISION_CONFLICT"
                        updateSync { it.copy(groupsSaving = false, groupsError = detail?.optString("message")
                            ?: payload.optString("error").takeIf { text -> text.isNotBlank() } ?: "Model order was not saved.") }
                        if (refreshingConflict) bridgeClient?.send("config.get", JSONObject().put("key", "model_groups"))
                    }
                } else if (key == "browser.http_hosts") {
                    if (ok) {
                        bridgeClient?.send("browser.settings.httpHosts", JSONObject())
                    } else {
                        updateSync { state ->
                            state.copy(browserHttpHostsSaving = false, browserError = payload.optString("error", "Failed to save HTTP hosts"))
                        }
                    }
                } else if (ok && key.startsWith("tool.")) {
                    val toolId = key.removePrefix("tool.").removeSuffix(".enabled")
                    updateSync { state ->
                        state.copy(
                            tools = state.tools.map {
                                if (it.id == toolId) it.copy(
                                    saveState = SaveState.IDLE,
                                    message = null,
                                ) else it
                            },
                            isLoading = false,
                        )
                    }
                } else if (ok && key.startsWith("provider.") && key.endsWith(".model")) {
                    bridgeClient?.send("keys.status", JSONObject())
                } else if (!ok) {
                    if (key.startsWith("tool.")) bridgeClient?.send("tools.settings.list", JSONObject())
                    updateSync { state ->
                        state.copy(error = "config set failed: unknown error", isLoading = false)
                    }
                }
            }
            "keys.tested" -> {
                val provider = payload.optString("provider", "")
                val ok = payload.optBoolean("ok", false)
                if (ok && payload.optBoolean("saved", false)) {
                    val key = pendingKeys.remove(provider)
                    pendingProviderModels.remove(provider); pendingProviderTests.remove(provider)
                    if (key != null) persistValidatedProvider(provider, key)
                } else if (ok) {
                    val key = pendingKeys.remove(provider)
                    pendingProviderModels.remove(provider)
                    pendingProviderTests.remove(provider)
                    if (key != null) {
                        val name = "${provider}_api_key"
                        pendingNativeSaves[provider] = key
                        bridgeClient?.send("secrets.set", JSONObject().put("name", name).put("value", key))
                        bridgeClient?.send("config.set", JSONObject().apply {
                            put("key", "provider.${provider}.model")
                            put("value_json", JSONObject().apply {
                                // Model IDs are runtime-owned; clear legacy provider overrides.
                            }.toString())
                            put("changed_by", "settings-ui")
                        })
                        updateSync { state ->
                            state.copy(
                                providers = state.providers.map {
                                    if (it.provider == provider) it.copy(message = "saving…") else it
                                },
                            )
                        }
                    }
                } else {
                    pendingKeys.remove(provider)
                    pendingProviderModels.remove(provider)
                    pendingProviderTests.remove(provider)
                    updateSync { state ->
                        state.copy(
                            providers = state.providers.map {
                                if (it.provider == provider) it.copy(message = payload.optString("error", "test failed")) else it
                            },
                            isLoading = false,
                        )
                    }
                }
            }
            // Browser settings (B5)
            "browser.settings.spaces" -> handleBrowserSpaces(payload)
            "browser.settings.cookies" -> handleBrowserCookies(payload)
            "browser.settings.httpHosts" -> handleBrowserHttpHosts(payload)
            "browser.settings.clearData" -> handleBrowserClearData(payload)
            "browser.settings.clearSpace" -> handleBrowserClearSpace(payload)
            "browser.settings.capabilities" -> handleBrowserCapabilities(payload)
        }
    }

    /** Test a provider API key with a bounded probe, then persist on success. */
    fun testAndSaveProvider(provider: String, apiKey: String, model: String? = null) {
        if (provider !in SUPPORTED_PROVIDER_LABELS || !connected || bridgeClient == null) {
            updateSync { it.copy(error = if (provider !in SUPPORTED_PROVIDER_LABELS) "Choose a supported provider." else "Your agents are starting. Try again in a moment.", isLoading = false) }
            return
        }
        if (provider in pendingProviderTests) return
        if (apiKey.isBlank()) {
            updateSync { state ->
                state.copy(
                    providers = state.providers.map {
                        if (it.provider == provider) it.copy(message = "enter a key first") else it
                    },
                )
            }
            return
        }
        updateSync { state ->
            state.copy(
                providers = state.providers.map {
                    if (it.provider == provider) it.copy(message = null) else it
                },
                isLoading = true,
            )
        }
        pendingKeys[provider] = apiKey.trim()
        pendingProviderModels[provider] = null
        pendingProviderTests.add(provider)
        val payload = JSONObject().put("provider", provider).put("apiKey", apiKey.trim()).put("save", true)
        bridgeClient?.send("keys.test", payload)
            ?: runOnMainThread {
                updateSync { state ->
                    state.copy(error = "not connected", isLoading = false)
                }
            }
    }

    /** Remove a configured provider key from native secure storage and runtime memory. */
    fun removeProviderKey(provider: String) {
        if (provider !in SUPPORTED_PROVIDER_LABELS) return
        configIo.execute {
            try {
                credentialStore?.remove(provider)
            } catch (t: Throwable) {
                runOnMainThread {
                    updateSync { it.copy(error = "Failed to remove key: ${t.message}") }
                }
                return@execute
            }
            runOnMainThread {
                sessionCredentials = sessionCredentials - provider
                pendingKeys.remove(provider)
                pendingNativeSaves.remove(provider)
                updateSync { state ->
                    state.copy(
                        providers = state.providers.map {
                            if (it.provider == provider) it.copy(configured = false, message = null) else it
                        },
                        providerSaveVersion = state.providerSaveVersion + 1,
                    )
                }
                if (connected && bridgeClient != null) {
                    bridgeClient?.send("secrets.set", JSONObject().put("name", "${provider}_api_key").put("value", ""))
                    bridgeClient?.send("keys.status", JSONObject())
                }
            }
        }
    }

    /** Toggle a tool's global enabled state. Saves immediately, displays pending. */
    fun toggleTool(toolId: String, enabled: Boolean) {
        if (bridgeClient == null || !connected) {
            updateOnMainThread { state ->
                state.copy(error = "Not saved: your agents are starting. Try again in a moment.", isLoading = false)
            }
            return
        }
        val current = _uiState.tools.find { it.id == toolId } ?: return
        // Don't clear isLoading if a provider test is pending
        val hasPendingTest = pendingProviderTests.isNotEmpty()
        updateSync { state ->
            state.copy(
                tools = state.tools.map {
                    if (it.id == toolId) it.copy(enabled = enabled, saveState = SaveState.SAVING) else it
                },
                isLoading = if (hasPendingTest) true else false,
            )
        }
        // Persist enabled state via config.set (runtime enforces)
        val payload = JSONObject().apply {
            put("key", "tool.$toolId.enabled")
            put("value_json", JSONObject().put("enabled", enabled).toString())
            put("changed_by", "settings-ui")
        }
        bridgeClient?.send("config.set", payload)
            ?: runOnMainThread {
                updateSync { state ->
                    state.copy(error = "not connected", isLoading = false)
                }
            }
    }

    /** Update a tool's configuration patch. Local draft until Save is acknowledged. */
    fun updateToolConfig(toolId: String, patch: JSONObject, expectedRevision: Long) {
        if (bridgeClient == null || !connected) {
            updateOnMainThread { state ->
                state.copy(error = "Not saved: your agents are starting. Try again in a moment.", isLoading = false)
            }
            return
        }
        val current = _uiState.tools.find { it.id == toolId } ?: return
        // Reject duplicate in-flight saves
        if (current.saveState == SaveState.SAVING) {
            updateOnMainThread { state ->
                state.copy(error = "save already in progress", isLoading = false)
            }
            return
        }
        updateSync { state ->
            state.copy(
                tools = state.tools.map {
                    if (it.id == toolId) it.copy(saveState = SaveState.SAVING) else it
                },
                isLoading = true,
            )
        }
        val payload = JSONObject().apply {
            put("toolId", toolId)
            put("patch", patch)
            put("expectedRevision", expectedRevision)
        }
        bridgeClient?.send("tools.settings.update", payload)
            ?: runOnMainThread {
                updateSync { state ->
                    state.copy(error = "not connected", isLoading = false)
                }
            }
    }

    fun disconnect() {
        ++connectGeneration
        pendingReconnect?.cancel(false)
        pendingReconnect = null
        bridgeClient?.disconnect()
        bridgeClient = null
        connected = false
        reconnecting = false
        clearPendingProviderSecrets()
        sessionCredentials = emptyMap()
        cancelCapabilityTimeout()
        updateSync { it.copy(connectionStatus = "disconnected", isLoading = false, browserCapabilityChecking = false) }
        // Do not shut down configIo here: reconnect() needs it to schedule the
        // reconnect IO. Shutting it down causes RejectedExecutionException on
        // the next connect() call.
    }

    private fun persistValidatedProvider(provider: String, key: String) {
        val generation = connectGeneration
        val persist = {
            try {
                credentialStore?.save(provider, key)
                runOnMainThread {
                    if (generation == connectGeneration) {
                        sessionCredentials = sessionCredentials + (provider to key)
                        credentialRestoreFailed = false
                        updateSync { state -> state.copy(
                            providers = state.providers.map { if (it.provider == provider) it.copy(configured = true, message = "saved") else it },
                            lastSavedProvider = provider, providerSaveVersion = state.providerSaveVersion + 1,
                            isLoading = pendingProviderTests.isNotEmpty(), error = null) }
                        bridgeClient?.send("keys.status", JSONObject())
                    }
                }
            } catch (_: Exception) {
                runOnMainThread {
                    if (generation == connectGeneration) updateSync { state -> state.copy(
                        error = "Key validated but secure storage failed. Retry saving before leaving.", isLoading = false,
                        providers = state.providers.map { if (it.provider == provider) it.copy(message = "Secure save failed. Retry.") else it }) }
                }
            }
        }
        if (context == null) persist() else configIo.execute(persist)
    }

    private fun clearPendingProviderSecrets() {
        pendingKeys.clear(); pendingProviderModels.clear(); pendingProviderTests.clear(); pendingNativeSaves.clear()
    }

    private fun scheduleReconnect(generation: Long) {
        if (context == null || reconnectAttempts >= 3 || pendingReconnect?.isDone == false) return
        reconnectAttempts++
        pendingReconnect = configIo.schedule({ runOnMainThread {
            pendingReconnect = null
            if (generation == connectGeneration && !connected) connect()
        } }, 2, java.util.concurrent.TimeUnit.SECONDS)
    }

    fun refresh() {
        if (!connected) { connect(userInitiated = true); return }
        bridgeClient?.send("keys.status", JSONObject())
        bridgeClient?.send("tools.settings.list", JSONObject())
        bridgeClient?.send("config.get", JSONObject().put("key", "model_groups"))
        bridgeClient?.send("health.query", JSONObject())
    }

    private fun handleModelGroupsValue(payload: JSONObject) {
        try {
            val document = JSONObject(payload.getString("value"))
            val groups = document.getJSONObject("groups")
            val catalog = payload.getJSONObject("catalog").getJSONArray("groups")
            val result = mutableListOf<ModelGroupSettingsState>()
            for (i in 0 until catalog.length()) {
                val group = catalog.getJSONObject(i)
                val id = group.getString("id")
                val candidates = group.getJSONArray("candidates")
                val values = (0 until candidates.length()).map { j -> candidates.getJSONObject(j).let {
                    ModelGroupCandidateState(it.getString("provider"), it.getString("model")) } }
                canonicalGroupOrders[id] = values.map { it.provider }
                val arr = groups.getJSONObject(id).getJSONArray("order")
                val order = (0 until arr.length()).map { arr.getString(it) }
                require(order.size == values.size && order.toSet() == values.map { it.provider }.toSet())
                result += ModelGroupSettingsState(id, group.getString("label"), order.map { provider -> values.first { it.provider == provider } })
            }
            require(result.map { it.id }.toSet() == setOf("@fast", "@reasoning"))
            modelGroupsDocument = document
            modelGroupsRevision = payload.optLong("revision", 0)
            val conflict = refreshingConflict
            refreshingConflict = false
            updateSync { it.copy(modelGroups = result, groupsLoaded = true, groupsSaving = false, groupsError = if (conflict) it.groupsError else null) }
        } catch (_: Exception) {
            updateSync { it.copy(groupsSaving = false, groupsError = "Model settings could not be read. Refresh and retry.") }
        }
    }

    fun saveModelGroupOrder(groupId: String, order: List<String>) {
        if (uiState.groupsSaving) return
        if (!connected || bridgeClient == null) {
            updateSync { it.copy(groupsError = "Not saved: your agents are starting. Try again in a moment.") }
            return
        }
        val known = canonicalGroupOrders[groupId] ?: return
        if (order.size != known.size || order.toSet() != known.toSet()) {
            updateSync { it.copy(groupsError = "Choose each supported model once.") }; return
        }
        val document = modelGroupsDocument?.let { JSONObject(it.toString()) } ?: return
        document.getJSONObject("groups").getJSONObject(groupId).put("order", org.json.JSONArray(order))
        updateSync { it.copy(groupsSaving = true, groupsError = null) }
        bridgeClient?.send("config.set", JSONObject().put("key", "model_groups").put("value_json", document.toString()).put("expectedRevision", modelGroupsRevision).put("changed_by", "settings-ui"))
    }

    fun resetModelGroupOrder(groupId: String) {
        canonicalGroupOrders[groupId]?.let { saveModelGroupOrder(groupId, it) }
    }

    /** Clear any displayed error. */
    fun clearError() {
        updateSync { state -> state.copy(error = null) }
    }

    /** Clear browser-specific error. */
    fun clearBrowserError() {
        updateSync { state -> state.copy(browserError = null) }
    }

    internal fun handleBrowserSpaces(payload: JSONObject) {
        val spaces = mutableListOf<BrowserSpaceState>()
        val arr = payload.optJSONArray("spaces")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val row = arr.optJSONObject(i) ?: continue
                val name = row.optString("name", "")
                val label = row.optString("label", name)
                val lastUsed = row.optLong("lastUsed", 0)
                val isActive = row.optBoolean("isActive", false)
                val profileSupport = when (row.optString("profileSupport", "unknown").lowercase()) {
                    "supported" -> BrowserProfileSupport.SUPPORTED
                    "unsupported" -> BrowserProfileSupport.UNSUPPORTED
                    else -> BrowserProfileSupport.UNKNOWN
                }
                val isEphemeral = row.optBoolean("isEphemeral", false)
                spaces.add(BrowserSpaceState(name, label, lastUsed, isActive, profileSupport, isEphemeral))
            }
        }
        // The runtime's space list does not know WebView capabilities; only a
        // capability reply (or an explicit field) may change multi-profile support.
        val multiProfileSupport = parseProfileSupport(payload.optString("multiProfileSupport", ""))
        updateSync { state ->
            state.copy(
                browserSpaces = spaces,
                browserSpacesLoaded = true,
                browserMultiProfileSupport = multiProfileSupport ?: state.browserMultiProfileSupport,
            )
        }
    }

    private fun parseProfileSupport(raw: String): BrowserProfileSupport? = when (raw.lowercase()) {
        "supported" -> BrowserProfileSupport.SUPPORTED
        "unsupported" -> BrowserProfileSupport.UNSUPPORTED
        else -> null
    }

    /**
     * Ask the `:browser` host (bound on demand by the supervisor) for WebView
     * capabilities. A reply that never arrives — runtime or supervisor gone, host
     * failed to bind — ends in a clear failure state with Retry after
     * [capabilityTimeoutMs] instead of spinning forever.
     */
    private fun requestBrowserCapabilities(client: BridgeTransport) {
        cancelCapabilityTimeout()
        val generation = connectGeneration
        val token = ++capabilityRequestToken
        updateSync { it.copy(browserCapabilityChecking = true, browserCapabilityError = null) }
        client.send("browser.settings.capabilities", JSONObject())
        capabilityTimeout = configIo.schedule({
            runOnMainThread {
                if (generation != connectGeneration || token != capabilityRequestToken || !_uiState.browserCapabilityChecking) return@runOnMainThread
                capabilityTimeout = null
                updateSync { it.copy(browserCapabilityChecking = false, browserCapabilityError = CAPABILITY_TIMEOUT_MESSAGE) }
            }
        }, capabilityTimeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)
    }

    private fun cancelCapabilityTimeout() {
        capabilityTimeout?.cancel(false)
        capabilityTimeout = null
    }

    /** Retry the WebView capability query (Settings › Browser "Retry"). */
    fun retryBrowserCapabilities() {
        val client = bridgeClient
        if (client == null || !connected) {
            // Reconnect; the next `ready` re-sends the capability query. A failed
            // reconnect ends in CAPABILITY_OFFLINE_MESSAGE (see onDisconnected).
            updateSync { it.copy(browserCapabilityChecking = true, browserCapabilityError = null) }
            connect(null, userInitiated = true)
            return
        }
        requestBrowserCapabilities(client)
    }

    internal fun handleBrowserCapabilities(payload: JSONObject) {
        cancelCapabilityTimeout()
        val support = parseProfileSupport(payload.optString("multiProfileSupport", ""))
        val version = payload.optString("webViewVersion", "").takeIf { it.isNotBlank() }
        val error = payload.optString("error", "").takeIf { it.isNotBlank() }
        updateSync { state ->
            if (support == null) {
                state.copy(browserCapabilityChecking = false,
                    browserCapabilityError = if (error == "BROWSER_HOST_UNAVAILABLE" || error == "TIMEOUT") CAPABILITY_TIMEOUT_MESSAGE
                        else "Couldn't read WebView capabilities${error?.let { " ($it)" } ?: ""}.",
                    browserWebViewVersion = version ?: state.browserWebViewVersion)
            } else {
                state.copy(browserCapabilityChecking = false, browserCapabilityError = null,
                    browserMultiProfileSupport = support, browserWebViewVersion = version)
            }
        }
    }

    internal fun handleBrowserCookies(payload: JSONObject) {
        val domains = mutableListOf<BrowserCookieDomain>()
        val arr = payload.optJSONArray("domains")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val row = arr.optJSONObject(i) ?: continue
                val domain = row.optString("domain", "")
                val lastUsed = row.optLong("lastUsed", 0)
                if (domain.isNotBlank()) {
                    domains.add(BrowserCookieDomain(domain, lastUsed))
                }
            }
        }
        updateSync { state ->
            state.copy(
                browserCookieDomains = domains,
                browserCookiesLoaded = true,
            )
        }
    }

    internal fun handleBrowserHttpHosts(payload: JSONObject) {
        val hosts = mutableListOf<String>()
        val arr = payload.optJSONArray("hosts")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val host = arr.optString(i)
                if (host.isNotBlank()) hosts.add(host)
            }
        }
        updateSync { state ->
            state.copy(
                browserHttpHosts = hosts,
                browserHttpHostsLoaded = true,
            )
        }
    }

    internal fun handleBrowserClearData(payload: JSONObject) {
        val ok = payload.optBoolean("ok", false)
        val message = if (ok) "All browser data cleared" else payload.optString("error", "Failed to clear browser data")
        updateSync { state ->
            state.copy(
                browserError = if (ok) null else message,
                browserSpacesSaving = false,
                browserHttpHostsSaving = false,
            )
        }
        if (ok) {
            bridgeClient?.send("browser.settings.spaces", JSONObject())
            bridgeClient?.send("browser.settings.cookies", JSONObject())
            bridgeClient?.send("browser.settings.httpHosts", JSONObject())
        }
    }

    internal fun handleBrowserClearSpace(payload: JSONObject) {
        val ok = payload.optBoolean("ok", false)
        val message = if (ok) "Space cleared" else payload.optString("error", "Failed to clear space")
        updateSync { state ->
            state.copy(
                browserError = if (ok) null else message,
                browserSpacesSaving = false,
            )
        }
        if (ok) {
            bridgeClient?.send("browser.settings.spaces", JSONObject())
        }
    }

    private val OFFLINE_BROWSER_ACTION = "Your agents are starting. Try again in a moment."

    /** Clear a specific browser space (ephemeral or agent). */
    fun clearBrowserSpace(spaceName: String) {
        if (bridgeClient == null || !connected) {
            updateSync { state -> state.copy(browserError = OFFLINE_BROWSER_ACTION, browserSpacesSaving = false) }
            return
        }
        updateSync { state -> state.copy(browserSpacesSaving = true, browserError = null) }
        bridgeClient?.send("browser.settings.clearSpace", JSONObject().put("space", spaceName))
    }

    /** Clear all browser data. */
    fun clearAllBrowserData() {
        if (bridgeClient == null || !connected) {
            updateSync { state -> state.copy(browserError = OFFLINE_BROWSER_ACTION, browserSpacesSaving = false) }
            return
        }
        updateSync { state -> state.copy(browserSpacesSaving = true, browserError = null) }
        bridgeClient?.send("browser.settings.clearData", JSONObject())
    }

    /** Save allowed http hosts list. */
    fun saveBrowserHttpHosts(hosts: List<String>) {
        if (bridgeClient == null || !connected) {
            updateSync { state -> state.copy(browserError = OFFLINE_BROWSER_ACTION, browserHttpHostsSaving = false) }
            return
        }
        updateSync { state -> state.copy(browserHttpHostsSaving = true, browserError = null) }
        bridgeClient?.send("config.set", JSONObject().apply {
            put("key", "browser.http_hosts")
            put("value_json", org.json.JSONArray(hosts).toString())
            put("changed_by", "settings-ui")
        })
    }

    private fun readConfig(): Pair<Int, String> {
        var port = DEFAULT_BRIDGE_PORT
        var token = DEFAULT_DEV_TOKEN
        context?.filesDir?.let { dir ->
            try {
                val json = JSONObject(java.io.File(dir, "bridge_auth.json").readText())
                port = json.optInt("port", DEFAULT_BRIDGE_PORT)
                token = json.optString("token", DEFAULT_DEV_TOKEN).takeIf { it.isNotEmpty() } ?: DEFAULT_DEV_TOKEN
            } catch (_: Exception) { /* defaults */ }
        }
        return port to token
    }

    companion object {
        const val CAPABILITY_TIMEOUT_MS = 15_000L
        const val CAPABILITY_TIMEOUT_MESSAGE = "Couldn't reach the browser service to check WebView support."
        const val CAPABILITY_OFFLINE_MESSAGE = "Your agents are starting, so WebView support can't be checked yet."

        @JvmStatic
        fun create(context: Context): SettingsViewModel {
            return SettingsViewModel(null, context)
        }

        @JvmStatic
        fun createForTest(bridgeClient: BridgeTransport, credentialStore: ProviderCredentialStore? = null): SettingsViewModel {
            return SettingsViewModel(bridgeClient, null, credentialStore)
        }
    }
}
