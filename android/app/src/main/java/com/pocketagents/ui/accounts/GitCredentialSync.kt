package com.pocketagents.ui.accounts

import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.security.GitCredentialNames
import com.pocketagents.security.GitCredentialStore
import org.json.JSONObject
import java.util.concurrent.Executor

/**
 * Android side of git credential custody (docs/git-integration-design.md §3.3).
 *
 * - Restore: Keystore contents go to runtime memory through the existing `secrets.set`
 *   mechanism (`name = git:<host>`), acknowledged per name like provider keys.
 * - Persist: the runtime sends `git.credentials.persist` (new sign-in, PAT, refreshed
 *   token, disconnect); this writes/deletes the Keystore entry off main and answers
 *   `git.credentials.persisted`. The runtime reports success only after that answer.
 *
 * Tokens pass through here only on their way into or out of the Keystore; nothing is
 * logged or kept.
 */
class GitCredentialSync(
    private val store: GitCredentialStore,
    private val io: Executor,
) {
    /** Keystore contents to restore (`git:<host>` to value). Blocking: call off main. */
    fun loadForRestore(): Map<String, String> = store.loadAll()

    /** Send restored values; returns the names whose `secrets.set` acks to await. */
    fun sendRestore(client: BridgeTransport, credentials: Map<String, String>): Set<String> {
        for ((name, value) in credentials) {
            client.send("secrets.set", JSONObject().put("name", name).put("value", value))
        }
        return credentials.keys
    }

    /** Ask the runtime to route refreshed tokens to this client. */
    fun attach(client: BridgeTransport) {
        client.send("git.credentials.attach", JSONObject())
    }

    /** Handle `git.credentials.persist`. Returns true when the frame was one. */
    fun handleFrame(client: BridgeTransport, type: String, payload: JSONObject): Boolean {
        if (type != "git.credentials.persist") return false
        val requestId = payload.optString("requestId", "")
        val op = payload.optString("op", "")
        val name = payload.optString("name", "")
        val value = if (payload.has("value")) payload.optString("value", "") else null
        io.execute {
            val failure = runCatching {
                require(requestId.isNotEmpty()) { "INVALID_REQUEST" }
                GitCredentialNames.requireName(name)
                when (op) {
                    "save" -> store.save(name, requireNotNull(value) { "INVALID_GIT_CREDENTIAL" })
                    "remove" -> store.remove(name)
                    else -> throw IllegalArgumentException("UNSUPPORTED_OP")
                }
            }.exceptionOrNull()
            val reply = JSONObject().put("requestId", requestId).put("ok", failure == null)
            if (failure != null) reply.put("error", "Secure storage failed. Try again.")
            client.send("git.credentials.persisted", reply)
        }
        return true
    }

    companion object {
        fun isGitSecretName(name: String): Boolean = GitCredentialNames.hostOf(name) != null
    }
}
