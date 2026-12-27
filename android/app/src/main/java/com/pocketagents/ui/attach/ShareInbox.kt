package com.pocketagents.ui.attach

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * What another app shared into PocketAgents and the owner has not placed in a chat yet.
 * Held in memory only: it carries temporary read access to the shared files, which ends
 * with the activity.
 */
object ShareInbox {
    var pending: SharePayload? by mutableStateOf(null)
        private set

    /** Raised on every share, so sharing the same text twice opens the screen twice. */
    var version: Long by mutableStateOf(0L)
        private set

    fun offer(payload: SharePayload) {
        pending = payload
        version++
    }

    fun clear() {
        pending = null
    }

    /** Reads an `ACTION_SEND` / `ACTION_SEND_MULTIPLE` intent; null for any other intent. */
    fun fromIntent(context: Context, intent: Intent?, referrer: Uri?): SharePayload? {
        val action = intent?.action ?: return null
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return null
        val uris = ArrayList<String>()
        if (action == Intent.ACTION_SEND) {
            stream(intent)?.let { uris += it.toString() }
        } else {
            streams(intent).forEach { uris += it.toString() }
        }
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
        return ShareFormat.payload(text, subject, uris, appLabel(context, referrer))
    }

    @Suppress("DEPRECATION")
    private fun stream(intent: Intent): Uri? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        else intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri

    @Suppress("DEPRECATION")
    private fun streams(intent: Intent): List<Uri> =
        (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
        else intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)).orEmpty()

    /** Name of the app that shared, from the activity referrer (`android-app://<package>`). */
    private fun appLabel(context: Context, referrer: Uri?): String {
        if (referrer?.scheme != "android-app") return ""
        val pkg = referrer.host?.takeIf { it.isNotBlank() && it != context.packageName } ?: return ""
        return runCatching {
            val pm = context.packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
        }.getOrDefault("")
    }
}
