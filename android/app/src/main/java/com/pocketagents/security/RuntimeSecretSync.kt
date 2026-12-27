package com.pocketagents.security

import com.pocketagents.bridge.BridgeTransport
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executor

/**
 * Android side of runtime secret custody (roadmap R3): MCP tokens, OAuth state, web-search
 * keys and the mail password. The runtime keeps them in memory only; this is the one
 * place they are written, under `rt:<name>` in the [SecretVault].
 *
 * - Restore: after each runtime start the stored values go to runtime memory in one
 *   `secrets.restore` frame, answered by `secrets.restored`.
 * - Persist: the runtime sends `secrets.persist` for every change; this writes or deletes
 *   the entry off main and answers `secrets.persisted`.
 *
 * Values pass through here only on their way into or out of the store; nothing is logged
 * or kept.
 */
class RuntimeSecretSync(
    private val vault: SecretVault,
    private val io: Executor,
) {
    /** Stored runtime secrets (runtime name to value). Blocking: call off main. */
    fun loadForRestore(): Map<String, String> =
        vault.loadAll(SecretVaultFormat.RUNTIME).mapKeys { it.key.removePrefix(SecretVaultFormat.RUNTIME) }

    fun sendRestore(client: BridgeTransport, secrets: Map<String, String>) {
        val entries = JSONArray()
        for ((name, value) in secrets) entries.put(JSONObject().put("name", name).put("value", value))
        client.send("secrets.restore", JSONObject().put("entries", entries))
    }

    /** Ask the runtime to route secret changes to this client. */
    fun attach(client: BridgeTransport) {
        client.send("secrets.attach", JSONObject())
    }

    /** Handle `secrets.persist`. Returns true when the frame was one. */
    fun handleFrame(client: BridgeTransport, type: String, payload: JSONObject): Boolean {
        if (type != "secrets.persist") return false
        val requestId = payload.optString("requestId", "")
        val op = payload.optString("op", "")
        val name = payload.optString("name", "")
        val value = if (payload.has("value")) payload.optString("value", "") else null
        io.execute {
            val failure = runCatching {
                require(requestId.isNotEmpty()) { "INVALID_REQUEST" }
                require(isRuntimeSecretName(name)) { "INVALID_SECRET_NAME" }
                when (op) {
                    "save" -> vault.put(SecretVaultFormat.RUNTIME + name, requireNotNull(value) { "INVALID_SECRET_VALUE" })
                    "remove" -> vault.remove(SecretVaultFormat.RUNTIME + name)
                    else -> throw IllegalArgumentException("UNSUPPORTED_OP")
                }
            }.exceptionOrNull()
            val reply = JSONObject().put("requestId", requestId).put("ok", failure == null)
            if (failure != null) reply.put("error", "Secure storage failed. Try again.")
            client.send("secrets.persisted", reply)
        }
        return true
    }

    companion object {
        /** Bootstrap marker: the runtime has not yet confirmed `secrets.restore`. */
        const val RESTORE_PENDING = "secrets.restore"
        private val runtimeName = Regex("^[A-Za-z0-9_.:-]{1,128}$")

        /** Provider keys and git credentials have their own families; they never come this way. */
        fun isRuntimeSecretName(name: String): Boolean =
            runtimeName.matches(name) && !name.startsWith(GitCredentialNames.PREFIX) &&
                ProviderCredentialEnvelope.providers.none { name == "${it}_api_key" }
    }
}
