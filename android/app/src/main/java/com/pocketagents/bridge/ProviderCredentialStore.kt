package com.pocketagents.bridge

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKeys
import org.json.JSONObject

/**
 * Store for provider API credentials.
 *
 * Two tiers:
 * 1. Bridge-backed (current): delegates to `secrets.set` RPC which McpManager
 *    persists encrypted in runtime SQLite. Works today but is not PRD-compliant
 *    for long-term key storage (PRD §79 requires Android Keystore).
 * 2. Keystore-backed (future): EncryptedSharedPreferences with a
 *    MasterKeys-generated AES256-GCM key in the Android Keystore. Keys never
 *    touch runtime disk or logs; session handoff passes them to runtime memory.
 *
 * The bridge-backed tier is wired now so the Settings page functions; the
 * Keystore tier is a follow-up once supervisor lifecycle + session handoff are
 * integrated. Record the PRD conflict in memory.md during implementation.
 */
sealed class ProviderCredentialStore {
    object NotConfigured : ProviderCredentialStore()

    data class BridgeBacked(
        val transport: BridgeTransport,
    ) : ProviderCredentialStore()

    data class KeystoreBacked(
        val context: Context,
        val prefsName: String = "pocketagents_provider_credentials",
    ) : ProviderCredentialStore()

    companion object {
        @JvmStatic
        fun createBridgeBacked(transport: BridgeTransport): ProviderCredentialStore =
            BridgeBacked(transport)

        @JvmStatic
        fun createKeystoreBacked(context: Context): ProviderCredentialStore {
            return KeystoreBacked(context = context)
        }

        /** Read a credential by name. Returns null if not stored. */
        fun read(store: ProviderCredentialStore, name: String): String? = when (store) {
            is NotConfigured -> null
            is BridgeBacked -> null
            is KeystoreBacked -> {
                try {
                    val prefs = EncryptedSharedPreferences.create(
                        store.prefsName,
                        masterKeyAlias(),
                        store.context,
                        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
                    )
                    prefs.getString(name, null)
                } catch (_: Exception) {
                    null
                }
            }
        }

        /** Write a credential by name. */
        fun write(store: ProviderCredentialStore, name: String, value: String) = when (store) {
            is NotConfigured -> Unit
            is BridgeBacked -> {
                store.transport.send("secrets.set", JSONObject().put("name", name).put("value", value))
            }
            is KeystoreBacked -> {
                try {
                    val prefs = EncryptedSharedPreferences.create(
                        store.prefsName,
                        masterKeyAlias(),
                        store.context,
                        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
                    )
                    prefs.edit().putString(name, value).apply()
                } catch (e: Exception) {
                    throw IllegalStateException("Failed to persist provider credential", e)
                }
            }
        }

        /** Remove a credential by name. */
        fun remove(store: ProviderCredentialStore, name: String) = when (store) {
            is NotConfigured -> Unit
            is BridgeBacked -> Unit
            is KeystoreBacked -> {
                try {
                    val prefs = EncryptedSharedPreferences.create(
                        store.prefsName,
                        masterKeyAlias(),
                        store.context,
                        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
                    )
                    prefs.edit().remove(name).apply()
                } catch (_: Exception) {
                    /* best-effort removal */
                }
            }
        }

        private fun masterKeyAlias(): String {
            return MasterKeys.getOrCreate(MasterKeys.AES256_GCM_SPEC)
        }
    }
}
