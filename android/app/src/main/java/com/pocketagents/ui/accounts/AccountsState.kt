package com.pocketagents.ui.accounts

import org.json.JSONObject

/** One connected git account as the runtime reports it (never a token). */
data class GitAccountUi(
    val host: String,
    val provider: String,
    val kind: String,
    val login: String,
    val displayName: String? = null,
    val email: String? = null,
    val verified: Boolean = true,
    /** connected | locked | needs_reconnect */
    val status: String = "connected",
    val isDefault: Boolean = false,
) {
    val isGithub: Boolean get() = provider == "github"
    val handle: String get() = if (isGithub) "@$login" else login
    val initial: String get() = (displayName?.firstOrNull { it.isLetterOrDigit() } ?: login.firstOrNull { it.isLetterOrDigit() } ?: '?').uppercase()
    val statusWord: String get() = when (status) {
        "connected" -> "Connected"
        "locked" -> "Waiting for secure storage"
        "needs_reconnect" -> "Sign in again"
        else -> status
    }
}

enum class DevicePhase { IDLE, STARTING, WAITING, SAVING, CONNECTED, EXPIRED, DENIED, ERROR }

data class DeviceFlowUi(
    val phase: DevicePhase = DevicePhase.IDLE,
    val flowId: String? = null,
    val userCode: String? = null,
    val verificationUri: String? = null,
    val expiresAtMillis: Long? = null,
    val login: String? = null,
    val displayName: String? = null,
    val code: String? = null,
    val error: String? = null,
) {
    /** The device flow cannot run (no GitHub App client id): offer a PAT instead. */
    val needsToken: Boolean get() = code == "GITHUB_CLIENT_ID_MISSING"
    val isActive: Boolean get() = phase == DevicePhase.STARTING || phase == DevicePhase.WAITING || phase == DevicePhase.SAVING
}

data class TokenFormUi(
    val submitting: Boolean = false,
    val requestId: String? = null,
    val host: String? = null,
    val error: String? = null,
    val savedLogin: String? = null,
    val savedHost: String? = null,
)

data class AccountsUiState(
    /** connecting | connected | disconnected */
    val connection: String = "connecting",
    val loaded: Boolean = false,
    val accounts: List<GitAccountUi> = emptyList(),
    val githubClientIdConfigured: Boolean = false,
    val device: DeviceFlowUi = DeviceFlowUi(),
    val token: TokenFormUi = TokenFormUi(),
    val removing: Set<String> = emptySet(),
    val clientIdSaving: Boolean = false,
    /** Page-level problem (restore failure, removal failure, config save failure). */
    val error: String? = null,
) {
    val github: GitAccountUi? get() = accounts.firstOrNull { it.isGithub }
}

/** Pure frame reducer for the Accounts screen (plain JVM tests). */
object AccountsReducer {
    fun reduce(state: AccountsUiState, type: String, payload: JSONObject, nowMillis: Long): AccountsUiState = when (type) {
        "git.accounts.updated" -> state.copy(
            loaded = true,
            accounts = parseAccounts(payload),
            githubClientIdConfigured = payload.optBoolean("githubClientIdConfigured", false),
            removing = state.removing.filter { host -> parseAccounts(payload).any { it.host == host } }.toSet(),
        )
        "git.github.device" -> state.copy(
            device = DeviceFlowUi(
                phase = DevicePhase.WAITING,
                flowId = payload.optString("flowId"),
                userCode = payload.optString("userCode"),
                verificationUri = payload.optString("verificationUri").takeIf { it.startsWith("https://github.com/") } ?: "https://github.com/login/device",
                expiresAtMillis = nowMillis + payload.optLong("expiresIn", 900) * 1000,
            ),
        )
        "git.github.deviceStatus" -> reduceDeviceStatus(state, payload)
        "git.accounts.added" -> {
            val requestId = payload.optString("requestId", "")
            if (state.token.requestId != null && requestId.isNotEmpty() && requestId != state.token.requestId) state
            else if (payload.optBoolean("ok", false)) {
                state.copy(token = TokenFormUi(savedLogin = payload.optString("login"), savedHost = payload.optString("host")))
            } else {
                state.copy(token = state.token.copy(submitting = false, error = payload.optString("error").ifBlank { "Could not add the account" }))
            }
        }
        "git.accounts.removed" -> {
            val host = payload.optString("host")
            if (payload.optBoolean("ok", false)) {
                state.copy(removing = state.removing - host, accounts = state.accounts.filterNot { it.host == host })
            } else {
                state.copy(removing = state.removing - host, error = payload.optString("error").ifBlank { "Could not disconnect $host" })
            }
        }
        "config.set" -> if (payload.optString("key") != CLIENT_ID_KEY) state else {
            if (payload.optBoolean("ok", false)) state.copy(clientIdSaving = false, error = null)
            else state.copy(clientIdSaving = false, error = payload.optJSONObject("error")?.optString("message")?.ifBlank { null } ?: "Client id was not saved")
        }
        "secrets.set" -> {
            val name = payload.optString("name")
            if (GitCredentialSync.isGitSecretName(name) && !payload.optBoolean("ok", false)) {
                state.copy(error = "A saved git account could not be restored. Disconnect it and connect again.")
            } else state
        }
        else -> state
    }

    private fun reduceDeviceStatus(state: AccountsUiState, payload: JSONObject): AccountsUiState {
        val flowId = payload.optString("flowId", "")
        val current = state.device
        // Ignore stale flows, except start errors (empty flow id) while starting.
        if (flowId.isNotEmpty() && current.flowId != null && flowId != current.flowId) return state
        if (flowId.isEmpty() && current.phase != DevicePhase.STARTING) return state
        val error = payload.optString("error").ifBlank { null }
        val next = when (payload.optString("status")) {
            "pending" -> current.copy(phase = DevicePhase.WAITING)
            "saving" -> current.copy(phase = DevicePhase.SAVING)
            "authorized" -> current.copy(
                phase = DevicePhase.CONNECTED,
                login = payload.optString("login").ifBlank { null },
                displayName = payload.optString("displayName").ifBlank { null },
                error = null,
            )
            "expired" -> current.copy(phase = DevicePhase.EXPIRED, error = error ?: "The code expired. Start again.")
            "denied" -> current.copy(phase = DevicePhase.DENIED, error = error ?: "Access was denied on GitHub.")
            "cancelled" -> DeviceFlowUi()
            "error" -> current.copy(phase = DevicePhase.ERROR, code = payload.optString("code").ifBlank { null }, error = error ?: "GitHub sign-in failed.")
            else -> current
        }
        return state.copy(device = next)
    }

    fun parseAccounts(payload: JSONObject): List<GitAccountUi> {
        val array = payload.optJSONArray("accounts") ?: return emptyList()
        return (0 until array.length()).mapNotNull { i ->
            val o = array.optJSONObject(i) ?: return@mapNotNull null
            val host = o.optString("host").ifBlank { return@mapNotNull null }
            GitAccountUi(
                host = host,
                provider = o.optString("provider", "generic"),
                kind = o.optString("kind", "pat"),
                login = o.optString("login"),
                displayName = o.optString("displayName").ifBlank { null },
                email = o.optString("email").ifBlank { null },
                verified = o.optBoolean("verified", true),
                status = o.optString("status", "connected"),
                isDefault = o.optBoolean("isDefault", false),
            )
        }
    }

    const val CLIENT_ID_KEY = "git.github.client_id"
}
