package com.pocketagents.security

import android.app.Activity
import android.app.Instrumentation
import android.content.Context
import android.content.ContextWrapper
import android.os.Bundle
import java.io.File
import java.util.UUID

/**
 * Dependency-free device check of the one secret store using the real AndroidKeystore.
 * Ciphertext files live only in a unique test cache directory and every Keystore alias
 * is unique to the run and deleted afterwards: the owner's real secrets are never touched.
 */
class ProviderCredentialInstrumentation : Instrumentation() {
    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        start()
    }

    override fun onStart() {
        val isolated = File(targetContext.cacheDir, "provider-custody-check-${UUID.randomUUID()}")
        var checks = 0
        var passed = false
        val aliases = mutableListOf<String>()
        try {
            check(isolated.mkdirs())
            val isolatedContext = object : ContextWrapper(targetContext) {
                override fun getApplicationContext(): Context = this
                override fun getFilesDir(): File = isolated
            }
            // Own Keystore aliases: the owner's vault key and old per-provider keys are never touched.
            val alias = "PocketAgents.CustodyCheck.${UUID.randomUUID()}"
            aliases += alias
            fun vault() = AndroidSecretVault(isolatedContext, alias)
            fun legacyProviders() = LegacyProviderCredentialFiles(isolatedContext, "$alias.provider.")
            fun legacyGit() = LegacyGitCredentialFiles(isolatedContext, "$alias.git.")
            fun providers() = AndroidProviderCredentialStore(vault(), legacyProviders())
            fun git() = AndroidGitCredentialStore(vault(), legacyGit())
            aliases += listOf("$alias.provider.gemini", "$alias.provider.groq", "$alias.git.github.com")

            // 1. Round trip through the vault, for all three families.
            val fakeKey = "local-device-check-${UUID.randomUUID()}"
            providers().save("gemini", fakeKey)
            check(providers().loadAll() == mapOf("gemini" to fakeKey))
            git().save("git:github.com", "{\"token\":\"$fakeKey\"}")
            check(git().loadAll().keys == setOf("git:github.com"))
            vault().put("rt:mcp_check_oauth", fakeKey)
            check(vault().loadAll("rt:") == mapOf("rt:mcp_check_oauth" to fakeKey))
            checks++

            // 2. Ciphertext only on disk, one directory, no secret name in a file name.
            val records = File(isolated, "vault").listFiles().orEmpty().filter { it.name.endsWith(".enc") }
            check(records.size == 3)
            check(records.none { it.readBytes().toString(Charsets.UTF_8).contains(fakeKey) })
            check(records.none { it.name.contains("gemini") || it.name.contains("github") })
            check(!File(isolated, "provider-keys").exists() && !File(isolated, "git-credentials").exists())
            checks++

            // 3. A record moved onto another name fails to decrypt (AAD binds the name).
            val geminiFile = File(isolated, "vault/${SecretVaultFormat.fileStem("provider:gemini")}.enc")
            val groqFile = File(isolated, "vault/${SecretVaultFormat.fileStem("provider:groq")}.enc")
            geminiFile.copyTo(groqFile)
            check(runCatching { providers().loadAll() }.isFailure)
            groqFile.delete()
            check(providers().loadAll().size == 1)
            checks++

            // 4. Remove deletes the record.
            providers().remove("gemini")
            git().remove("git:github.com")
            vault().remove("rt:mcp_check_oauth")
            check(providers().loadAll().isEmpty() && git().loadAll().isEmpty() && vault().loadAll("rt:").isEmpty())
            checks++

            // 5. Records written by an older build move into the vault; old files and keys go.
            legacyProviders().writeForTest("gemini", fakeKey)
            legacyProviders().writeForTest("groq", "$fakeKey-groq")
            legacyGit().writeForTest("github.com", "$fakeKey-git")
            check(File(isolated, "provider-keys/gemini.enc").exists())
            check(providers().loadAll() == mapOf("gemini" to fakeKey, "groq" to "$fakeKey-groq"))
            check(git().loadAll() == mapOf("git:github.com" to "$fakeKey-git"))
            check(!File(isolated, "provider-keys").exists() && !File(isolated, "git-credentials").exists())
            val keyStore = java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            check(!keyStore.containsAlias("$alias.provider.gemini") && !keyStore.containsAlias("$alias.git.github.com"))
            check(providers().loadAll().size == 2)
            checks++

            // 6. An old record that cannot be read blocks the move and is left in place.
            providers().remove("gemini")
            legacyProviders().writeForTest("gemini", fakeKey)
            val old = File(isolated, "provider-keys/gemini.enc")
            val damaged = old.readBytes()
            damaged[damaged.lastIndex] = (damaged.last().toInt() xor 1).toByte()
            old.writeBytes(damaged)
            check(runCatching { providers().loadAll() }.isFailure)
            check(old.exists())
            old.parentFile?.deleteRecursively()

            // 7. Tampered vault ciphertext is rejected.
            val record = File(isolated, "vault/${SecretVaultFormat.fileStem("provider:groq")}.enc")
            val bytes = record.readBytes()
            bytes[bytes.lastIndex] = (bytes.last().toInt() xor 1).toByte()
            record.writeBytes(bytes)
            check(runCatching { providers().loadAll() }.isFailure)
            checks++
            passed = true
        } catch (_: Exception) {
            // No exception messages, key material or ciphertext enters instrumentation output.
        } finally {
            isolated.deleteRecursively()
            runCatching {
                val keyStore = java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
                for (alias in aliases) if (keyStore.containsAlias(alias)) keyStore.deleteEntry(alias)
            }
        }
        finish(if (passed) Activity.RESULT_OK else Activity.RESULT_CANCELED, Bundle().apply {
            putString("stream", if (passed)
                "\nSecret store: $checks checks passed (vault round-trip, ciphertext-only disk, name binding, remove, move from older stores, tamper rejection).\n"
                else "\nSECRET_STORE_CHECK_FAILED\n")
            putInt("checksPassed", checks)
        })
    }
}
