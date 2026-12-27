package com.pocketagents.ui

import org.json.JSONObject

/** Availability of a tool implementation on this device. */
enum class Availability { AVAILABLE, UNSUPPORTED, UNAVAILABLE }

/** Save progress state for a settings editor. */
enum class SaveState { IDLE, DIRTY, SAVING, ERROR }

/** Search engine options for web_search tool configuration. */
enum class SearchProvider { AUTO, BRAVE, TAVILY, DUCKDUCKGO }

/** Memory search mode options. */
enum class MemorySearchMode { LOCAL, FTS, SEMANTIC }

/** Shell execution backend options. */
enum class ShellBackend { LOCAL, TERMUX, NONE }

/** Typed configuration for a single tool. */
sealed interface ToolConfig {
    data class WebSearch(
        val provider: SearchProvider,
    ) : ToolConfig

    data class MemorySearch(
        val mode: MemorySearchMode,
        val maxResults: Int,
    ) : ToolConfig

    data class ShellExec(
        val backend: ShellBackend,
        val workDir: String,
        val allowWrite: Boolean,
    ) : ToolConfig

    data class DeviceHealth(
        val checkIntervalSec: Int,
        val metrics: List<String>,
    ) : ToolConfig

    data class CliAgent(
        val adapterId: String,
        val timeoutSec: Int,
    ) : ToolConfig
}

/** Current acknowledged state of a single tool's settings. */
data class ToolSettingsState(
    val id: String,
    val enabled: Boolean,
    val availability: Availability,
    val config: ToolConfig,
    val revision: Long,
    val saveState: SaveState,
    val message: String?,
)

/** Provider credential status. */
data class ProviderSettingsState(
    val provider: String,
    val label: String,
    val configured: Boolean,
    val message: String?,
    val model: String?,
    val defaultModel: String?,
    val needsMigration: Boolean = false,
)

data class ModelGroupCandidateState(val provider: String, val model: String)
data class ModelGroupSettingsState(val id: String, val label: String, val candidates: List<ModelGroupCandidateState>)

/** Providers that answer without a key (free daily allowance); a key only raises limits. */
val KEYLESS_PROVIDERS = setOf("opencode", "kilo")

/** Where to get a key, shown on the provider page. */
val PROVIDER_KEY_SITES = mapOf(
    "gemini" to "aistudio.google.com/apikey",
    "groq" to "console.groq.com/keys",
    "openrouter" to "openrouter.ai/keys",
    "nvidia" to "build.nvidia.com",
    "opencode" to "opencode.ai/zen",
    "kilo" to "app.kilocode.ai",
)

val SUPPORTED_PROVIDER_LABELS = linkedMapOf(
    "gemini" to "Gemini", "groq" to "Groq", "openrouter" to "OpenRouter", "nvidia" to "NVIDIA",
    "opencode" to "OpenCode", "kilo" to "Kilo",
)

/** Browser space profile support status. */
enum class BrowserProfileSupport { SUPPORTED, UNSUPPORTED, UNKNOWN }

/** A browser space/profile. */
data class BrowserSpaceState(
    val name: String,
    val label: String,
    val lastUsed: Long,
    val isActive: Boolean,
    val profileSupport: BrowserProfileSupport,
    val isEphemeral: Boolean = false,
)

/** A cookie domain entry for the owner space. */
data class BrowserCookieDomain(
    val domain: String,
    val lastUsed: Long,
)

/** Overall settings UI state. */
data class SettingsUiState(
    val providers: List<ProviderSettingsState> = SUPPORTED_PROVIDER_LABELS.map { (id, label) ->
        ProviderSettingsState(id, label, false, null, null, null)
    },
    val tools: List<ToolSettingsState> = emptyList(),
    val skills: List<Pair<String, String>> = emptyList(),
    val servers: List<Pair<String, String>> = emptyList(),
    val skillsLoaded: Boolean = false,
    val serversLoaded: Boolean = false,
    val isLoading: Boolean = false,
    val error: String? = null,
    val connectionStatus: String = "unknown",
    val modelGroups: List<ModelGroupSettingsState> = emptyList(),
    val groupsSaving: Boolean = false,
    val groupsError: String? = null,
    val groupsLoaded: Boolean = false,
    val healthSnapshot: HealthSnapshot? = null,
    val lastSavedProvider: String? = null,
    val providerSaveVersion: Long = 0,
    // Browser settings (B5)
    val browserSpaces: List<BrowserSpaceState> = emptyList(),
    val browserCookieDomains: List<BrowserCookieDomain> = emptyList(),
    val browserHttpHosts: List<String> = emptyList(),
    val browserMultiProfileSupport: BrowserProfileSupport = BrowserProfileSupport.UNKNOWN,
    val browserSpacesLoaded: Boolean = false,
    val browserCookiesLoaded: Boolean = false,
    val browserHttpHostsLoaded: Boolean = false,
    val browserSpacesSaving: Boolean = false,
    val browserHttpHostsSaving: Boolean = false,
    val browserError: String? = null,
    /** True while the WebView capability query is in flight. */
    val browserCapabilityChecking: Boolean = false,
    /** Set when the capability query failed or timed out; Settings › Browser offers Retry. */
    val browserCapabilityError: String? = null,
    /** Installed Android System WebView version reported by `:browser`, when known. */
    val browserWebViewVersion: String? = null,
)

/** Builds a ToolConfig from a JSON payload received from the bridge. */
fun toolConfigFromJson(id: String, payload: JSONObject): ToolConfig {
    val configObj = payload.optJSONObject("config") ?: JSONObject()
    val kind = payload.optString("kind", "")
    return when (kind) {
        "web_search" -> ToolConfig.WebSearch(
            provider = searchProviderFromString(configObj.optString("provider", "auto")),
        )
        "memory_search" -> ToolConfig.MemorySearch(
            mode = memorySearchModeFromString(configObj.optString("mode", "local")),
            maxResults = configObj.optInt("maxResults", 20),
        )
        "shell_exec" -> ToolConfig.ShellExec(
            backend = shellBackendFromString(configObj.optString("backend", "none")),
            workDir = configObj.optString("workDir", ""),
            allowWrite = configObj.optBoolean("allowWrite", false),
        )
        "device_health" -> ToolConfig.DeviceHealth(
            checkIntervalSec = configObj.optInt("checkIntervalSec", 300),
            metrics = try {
                val arr = configObj.optJSONArray("metrics")
                if (arr != null) {
                    (0 until arr.length()).map { arr.optString(it, "") }
                } else emptyList()
            } catch (_: Exception) {
                emptyList()
            },
        )
        "cli_agent" -> ToolConfig.CliAgent(
            adapterId = configObj.optString("adapterId", ""),
            timeoutSec = configObj.optInt("timeoutSec", 30),
        )
        else -> ToolConfig.WebSearch(provider = SearchProvider.AUTO)
    }
}

fun searchProviderFromString(s: String): SearchProvider = when (s.lowercase()) {
    "brave" -> SearchProvider.BRAVE
    "tavily" -> SearchProvider.TAVILY
    "duckduckgo" -> SearchProvider.DUCKDUCKGO
    else -> SearchProvider.AUTO
}

fun memorySearchModeFromString(s: String): MemorySearchMode = when (s.lowercase()) {
    "fts" -> MemorySearchMode.FTS
    "semantic" -> MemorySearchMode.SEMANTIC
    else -> MemorySearchMode.LOCAL
}

fun shellBackendFromString(s: String): ShellBackend = when (s.lowercase()) {
    "local" -> ShellBackend.LOCAL
    "termux" -> ShellBackend.TERMUX
    else -> ShellBackend.NONE
}

fun availabilityFromString(s: String): Availability = when (s.lowercase()) {
    "available" -> Availability.AVAILABLE
    "unsupported" -> Availability.UNSUPPORTED
    else -> Availability.UNAVAILABLE
}

/** Copy for the Settings › Browser WebView capability card, derived from state only. */
data class BrowserCapabilityCopy(val title: String, val body: String, val checking: Boolean, val canRetry: Boolean)

fun browserCapabilityCopy(state: SettingsUiState): BrowserCapabilityCopy {
    val version = state.browserWebViewVersion
    return when {
        state.browserMultiProfileSupport == BrowserProfileSupport.SUPPORTED -> BrowserCapabilityCopy(
            "Multi-profile supported",
            "Each agent and ephemeral task gets an isolated cookie jar" + (version?.let { " (WebView $it)." } ?: "."),
            checking = false, canRetry = false,
        )
        state.browserMultiProfileSupport == BrowserProfileSupport.UNSUPPORTED -> BrowserCapabilityCopy(
            "Multi-profile unavailable",
            (version?.let { "This phone has Android System WebView $it. " } ?: "")
                + "Spaces need WebView 124 or newer — update Android System WebView from the Play Store.",
            checking = false, canRetry = false,
        )
        state.browserCapabilityChecking -> BrowserCapabilityCopy(
            "Checking multi-profile support…", "Starting the browser service to read WebView capabilities.",
            checking = true, canRetry = false,
        )
        state.browserCapabilityError != null -> BrowserCapabilityCopy(
            "Couldn't check WebView support", state.browserCapabilityError,
            checking = false, canRetry = true,
        )
        else -> BrowserCapabilityCopy(
            "WebView support not checked yet", "Checked once your agents have started.",
            checking = false, canRetry = true,
        )
    }
}
