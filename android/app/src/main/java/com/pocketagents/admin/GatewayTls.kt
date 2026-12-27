package com.pocketagents.admin

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.math.BigInteger
import java.net.Socket
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.Principal
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.Date
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.X509ExtendedKeyManager
import javax.security.auth.x500.X500Principal

/**
 * TLS identity of the Admin Gateway (docs/pa-cli-design.md §3.2): one self-signed EC P-256
 * certificate, used by the USB and Wi-Fi listeners alike. Computers pin its SHA-256
 * [fingerprint] at pairing time (it is the SPAKE2 AAD) and refuse any other certificate.
 *
 * The private key is generated inside the Android Keystore and never leaves it; the
 * Keystore also self-signs the certificate. TLS uses the key through [SingleKeyManager],
 * so no exportable copy is ever made. Deleting the app (or the key) changes the
 * fingerprint, and every computer must pair again.
 */
class GatewayTls(private val privateKey: PrivateKey, val certificate: X509Certificate) {

    /** Lowercase hex SHA-256 of the DER certificate. */
    val fingerprint: String = sha256Hex(certificate.encoded)

    /** Server-side context: TLS with this certificate only, no client authentication. */
    fun sslContext(): SSLContext = SSLContext.getInstance("TLS").apply {
        init(arrayOf(SingleKeyManager(privateKey, certificate)), null, SecureRandom())
    }

    private class SingleKeyManager(private val key: PrivateKey, private val cert: X509Certificate) : X509ExtendedKeyManager() {
        override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?) = ALIAS
        override fun chooseEngineServerAlias(keyType: String?, issuers: Array<out Principal>?, engine: SSLEngine?) = ALIAS
        override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?) = arrayOf(ALIAS)
        override fun getCertificateChain(alias: String?) = if (alias == ALIAS) arrayOf(cert) else null
        override fun getPrivateKey(alias: String?) = if (alias == ALIAS) key else null
        override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?): String? = null
        override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null
    }

    companion object {
        private const val ALIAS = "pocketagents_admin_gateway_tls"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        /** TLS 1.3 only; both ends (Conscrypt on API 29+, Node 24) support it. */
        val PROTOCOLS = arrayOf("TLSv1.3")

        /** Loads the Keystore identity, creating it on first use. Blocking; call off the main thread. */
        fun loadOrCreate(): GatewayTls {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            if (!keyStore.containsAlias(ALIAS)) generate()
            val key = keyStore.getKey(ALIAS, null) as PrivateKey
            val cert = keyStore.getCertificate(ALIAS) as X509Certificate
            return GatewayTls(key, cert)
        }

        private fun generate() {
            val now = System.currentTimeMillis()
            val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA384, KeyProperties.DIGEST_SHA512)
                .setCertificateSubject(X500Principal("CN=PocketAgents Admin Gateway"))
                .setCertificateSerialNumber(BigInteger(63, SecureRandom()).add(BigInteger.ONE))
                .setCertificateNotBefore(Date(now - 24L * 60 * 60 * 1000))
                .setCertificateNotAfter(Date(now + 20L * 365 * 24 * 60 * 60 * 1000))
                .build()
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE).apply { initialize(spec) }.generateKeyPair()
        }

        fun sha256Hex(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    }
}
