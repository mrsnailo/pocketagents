package com.pocketagents.ui.remote

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.R
import com.pocketagents.admin.FileAdminTokenStore
import com.pocketagents.admin.RemoteAccessManager
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonGroup
import com.pocketagents.ui.components.PaButtonGroupOption
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.components.PaSwitchItem
import com.pocketagents.ui.components.SectionHeader
import com.pocketagents.ui.theme.JetBrainsMonoFamily
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** One computer paired with this phone (from the supervisor's hashed device file). */
data class RemoteDeviceRow(val id: String, val name: String, val scopes: List<String>, val lastSeenAt: Long?, val expiresAt: Long)

/** A decision the owner must make on the phone (pairing or a provider-key change). */
data class RemoteConfirmation(val id: String, val kind: String, val deviceName: String, val detail: String, val scopes: List<String>)

data class RemoteAccessUi(
    val enabled: Boolean = false,
    val port: Int = RemoteAccessManager.PORT,
    val expiresAt: Long = 0L,
    val error: String? = null,
    val pairingCode: String? = null,
    val pairingExpiresAt: Long = 0L,
    val lockedUntil: Long = 0L,
    val connected: List<String> = emptyList(),
    val pending: List<RemoteConfirmation> = emptyList(),
    val devices: List<RemoteDeviceRow> = emptyList(),
    val now: Long = 0L,
    /** SHA-256 hex of the gateway TLS certificate; `pa pair` prints the same prefix. */
    val fingerprint: String? = null,
    val wifiAllowed: Boolean = false,
    val wifiListening: Boolean = false,
    val wifiAddress: String? = null,
    val wifiServiceName: String? = null,
    val wifiError: String? = null,
)

/** The Status screen's network line: private only while Remote access is off. */
fun networkExposureRow(remote: RemoteAccessUi): Pair<String, String> {
    if (!remote.enabled) return "Private to this phone" to "Nothing on it is reachable from the network"
    val until = if (remote.expiresAt > 0) " until ${clock(remote.expiresAt)}" else ""
    return if (remote.wifiListening && remote.wifiAddress != null) {
        "Remote access is on" to "Paired computers can reach it at ${remote.wifiAddress}:${remote.port}$until"
    } else {
        "Remote access is on" to "Paired computers can reach it over USB$until"
    }
}

/** First 16 hex chars of the certificate fingerprint, grouped for reading aloud. */
fun fingerprintPrefix(fingerprint: String): String =
    fingerprint.take(RemoteAccessManager.FP_PREFIX_CHARS).uppercase().chunked(4).joinToString(" ")

/**
 * Reads the state the supervisor (`:main`) publishes. The UI runs in another process, so
 * these app-private files are the contract; the UI never writes them.
 */
fun readRemoteAccess(filesDir: File, now: Long): RemoteAccessUi {
    val state = runCatching { JSONObject(File(filesDir, RemoteAccessManager.STATE_FILE).readText()) }.getOrNull()
    val devices = runCatching { FileAdminTokenStore.decode(File(filesDir, RemoteAccessManager.DEVICES_FILE).readText()) }.getOrDefault(emptyList())
        .filter { it.isActive(now) }
        .sortedByDescending { it.createdAt }
        .map { RemoteDeviceRow(it.id, it.name, it.scopes.map { s -> s.wire }.sorted(), it.lastSeenAt, it.expiresAt) }
    if (state == null) return RemoteAccessUi(devices = devices, now = now)
    fun strings(key: String, o: JSONObject = state) = o.optJSONArray(key)?.let { a -> (0 until a.length()).map { a.optString(it) } }.orEmpty()
    val pairing = state.optJSONObject("pairing")
    val pending = state.optJSONArray("pending")?.let { a ->
        (0 until a.length()).mapNotNull { i -> a.optJSONObject(i) }.map {
            RemoteConfirmation(it.optString("id"), it.optString("kind"), it.optString("deviceName"), it.optString("detail"), strings("scopes", it))
        }
    }.orEmpty()
    val enabled = state.optBoolean("enabled", false)
    val wifi = state.optJSONObject("wifi")
    fun JSONObject.text(key: String) = optString(key).takeIf { has(key) && !isNull(key) && it.isNotBlank() }
    return RemoteAccessUi(
        enabled = enabled,
        port = state.optInt("port", RemoteAccessManager.PORT),
        expiresAt = state.optLong("expiresAt"),
        error = state.optString("error").takeIf { state.has("error") && !state.isNull("error") && it.isNotBlank() },
        pairingCode = pairing?.optString("code")?.takeIf { enabled && pairing.optLong("expiresAt") > now },
        pairingExpiresAt = pairing?.optLong("expiresAt") ?: 0L,
        lockedUntil = state.optLong("lockedUntil"),
        connected = if (enabled) strings("connected") else emptyList(),
        pending = if (enabled) pending else emptyList(),
        devices = devices,
        now = now,
        fingerprint = state.text("fingerprint"),
        wifiAllowed = wifi?.optBoolean("allowed", false) ?: false,
        wifiListening = enabled && wifi?.optBoolean("listening", false) == true,
        wifiAddress = wifi?.text("address")?.takeIf { enabled },
        wifiServiceName = wifi?.text("serviceName")?.takeIf { enabled },
        wifiError = wifi?.text("error")?.takeIf { enabled },
    )
}

/**
 * Polls the published state while the caller is composed: every second on the Remote
 * access screen or while it is on (codes, countdowns, confirmations), otherwise every 5 s.
 */
@Composable
fun rememberRemoteAccessState(alwaysFast: Boolean = false): State<RemoteAccessUi> {
    val context = LocalContext.current
    return produceState(RemoteAccessUi()) {
        while (true) {
            value = withContext(Dispatchers.IO) { readRemoteAccess(context.filesDir, System.currentTimeMillis()) }
            delay(if (alwaysFast || value.enabled) 1_000 else 5_000)
        }
    }
}

fun sendRemoteAccess(context: Context, action: String, extras: Intent.() -> Unit = {}) {
    context.startService(Intent(action).setClassName(context, "com.pocketagents.supervisor.SupervisorService").apply(extras))
}

private val TTL_OPTIONS = listOf(
    PaButtonGroupOption("900000", "15 min"),
    PaButtonGroupOption("3600000", "1 hour"),
    PaButtonGroupOption("14400000", "4 hours"),
)

private fun clock(ms: Long): String = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(ms))

private fun ago(now: Long, at: Long?): String {
    if (at == null || at <= 0) return "never connected"
    val minutes = ((now - at) / 60_000).coerceAtLeast(0)
    return when {
        minutes < 1 -> "seen just now"
        minutes < 60 -> "seen $minutes min ago"
        minutes < 48 * 60 -> "seen ${minutes / 60} h ago"
        else -> "seen ${minutes / (24 * 60)} d ago"
    }
}

/** Kept short: the list item shows two lines, also at large font sizes. The footer explains the rest. */
private fun wifiSupporting(state: RemoteAccessUi): String = when {
    !state.wifiAllowed -> "Off · USB only"
    !state.enabled -> "Starts with Remote access"
    state.wifiListening -> "Listening at ${state.wifiAddress}:${state.port}"
    state.wifiError == "WIFI_CHANGED" -> "Wi-Fi changed. Toggle to resume."
    state.wifiError == "WIFI_LOST" -> "Left the Wi-Fi. Toggle to resume."
    state.wifiError == "BIND_FAILED" -> "Port ${state.port} is in use"
    state.wifiError != null -> "Could not start (${state.wifiError})"
    else -> "Waiting for Wi-Fi"
}

/** Settings › Remote access: USB through `adb forward`, plus the same Wi-Fi network when allowed. */
@Composable
fun RemoteAccessPage(
    state: RemoteAccessUi,
    selectedTtlMs: Long,
    onSelectTtl: (Long) -> Unit,
    onToggle: (Boolean) -> Unit,
    onToggleWifi: (Boolean) -> Unit,
    onPair: () -> Unit,
    onCancelPair: () -> Unit,
    onRevoke: (RemoteDeviceRow) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        PaListGroup {
            PaSwitchItem(
                headline = "Remote access",
                checked = state.enabled,
                onToggle = onToggle,
                supporting = when {
                    state.enabled -> "On · ${if (state.wifiListening) "USB + Wi-Fi" else "USB"} · until ${clock(state.expiresAt)}"
                    state.error == "BIND_FAILED" -> "Could not start: port ${state.port} is in use"
                    state.error != null -> "Could not start (${state.error})"
                    else -> "Off · the phone is not listening"
                },
                index = 0,
                count = 3,
            )
            PaSwitchItem(
                headline = "Also over Wi-Fi",
                checked = state.wifiAllowed,
                onToggle = onToggleWifi,
                supporting = wifiSupporting(state),
                index = 1,
                count = 3,
            )
            PaListItem(
                headline = "Connected",
                supporting = when (state.connected.size) {
                    0 -> if (state.enabled) "No computer connected" else "—"
                    else -> state.connected.joinToString(", ")
                },
                leading = { Icon(painterResource(R.drawable.ms_terminal), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                index = 2,
                count = 3,
            )
        }

        SectionHeader("Turn off after")
        PaButtonGroup(
            options = TTL_OPTIONS,
            selectedId = selectedTtlMs.toString(),
            onSelect = { onSelectTtl(it.toLong()) },
            modifier = Modifier.fillMaxWidth(),
        )

        SectionHeader("Pair a computer")
        val code = state.pairingCode
        if (code != null) {
            val left = ((state.pairingExpiresAt - state.now) / 1000).coerceAtLeast(0)
            Surface(
                shape = RoundedCornerShape(6.dp),
                color = MaterialTheme.colorScheme.surfaceContainerHigh,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "${code.take(3)} ${code.drop(3)}",
                        fontFamily = JetBrainsMonoFamily,
                        fontWeight = FontWeight.SemiBold,
                        style = MaterialTheme.typography.headlineLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.semantics { contentDescription = "Pairing code ${code.toList().joinToString(" ")}" },
                    )
                    Text(
                        text = "Expires in %d:%02d · single use".format(left / 60, left % 60),
                        style = MaterialTheme.typography.labelLarge,
                        fontFamily = JetBrainsMonoFamily,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        text = if (state.wifiListening)
                            "On a computer on the same Wi-Fi, run  pa pair  and pick this phone (or  pa pair --host ${state.wifiAddress} ). Over USB:  pa connect --usb  then  pa pair . Enter this code; you confirm the computer here before it gets access."
                        else
                            "With the phone connected by USB, run  pa connect --usb  then  pa pair  on the computer and enter this code. You confirm the computer here before it gets access.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    state.fingerprint?.let { fp ->
                        Text(
                            text = "Phone certificate ${fingerprintPrefix(fp)}" + (state.wifiServiceName?.let { " · $it" } ?: ""),
                            style = MaterialTheme.typography.labelLarge,
                            fontFamily = JetBrainsMonoFamily,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    PaButton(label = "Cancel", onClick = onCancelPair, kind = PaButtonKind.TEXT, height = 48.dp)
                }
            }
        } else {
            val locked = state.lockedUntil > state.now
            PaListGroup {
                PaListItem(
                    headline = "Pair a computer",
                    supporting = if (locked) "Too many wrong codes. Try again at ${clock(state.lockedUntil)}." else "One-time code for pa pair; turns access on",
                    leading = { Icon(painterResource(R.drawable.ms_add_link), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                    onClick = if (locked) null else onPair,
                    enabled = !locked,
                    index = 0,
                    count = 1,
                )
            }
        }

        SectionHeader("Paired computers")
        PaListGroup {
            if (state.devices.isEmpty()) {
                PaListItem(headline = "No computers paired", supporting = "Paired computers appear here with their scopes", index = 0, count = 1)
            }
            state.devices.forEachIndexed { index, device ->
                PaListItem(
                    headline = device.name,
                    supporting = "${device.scopes.joinToString(", ")} · ${ago(state.now, device.lastSeenAt)}",
                    trailing = { PaButton(label = "Revoke", onClick = { onRevoke(device) }, kind = PaButtonKind.DANGER_OUTLINED, height = 48.dp) },
                    index = index,
                    count = state.devices.size,
                )
            }
        }

        Text(
            text = "While on, the phone listens on 127.0.0.1:${state.port} for USB (adb forward) and, if Wi-Fi is allowed, on its Wi-Fi address for computers on the same network. Never on mobile data or the internet. Connections are encrypted (TLS) and pinned to this phone's certificate. Keys can be set from a computer but never read back.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** Route wrapper with the supervisor intents; used by Settings. */
@Composable
fun RemoteAccessRoute(selectedTtlMs: Long, onSelectTtl: (Long) -> Unit) {
    val context = LocalContext.current
    val state by rememberRemoteAccessState(alwaysFast = true)
    RemoteAccessPage(
        state = state,
        selectedTtlMs = selectedTtlMs,
        onSelectTtl = { ttl ->
            onSelectTtl(ttl)
            // Changing the TTL while on restarts the countdown from now.
            if (state.enabled) sendRemoteAccess(context, RemoteAccessManager.ACTION_ENABLE) { putExtra(RemoteAccessManager.EXTRA_TTL_MS, ttl) }
        },
        onToggle = { on ->
            if (on) sendRemoteAccess(context, RemoteAccessManager.ACTION_ENABLE) { putExtra(RemoteAccessManager.EXTRA_TTL_MS, selectedTtlMs) }
            else sendRemoteAccess(context, RemoteAccessManager.ACTION_DISABLE)
        },
        onToggleWifi = { on -> sendRemoteAccess(context, RemoteAccessManager.ACTION_SET_WIFI) { putExtra(RemoteAccessManager.EXTRA_ENABLED, on) } },
        onPair = { sendRemoteAccess(context, RemoteAccessManager.ACTION_PAIR_START) },
        onCancelPair = { sendRemoteAccess(context, RemoteAccessManager.ACTION_PAIR_CANCEL) },
        onRevoke = { device -> sendRemoteAccess(context, RemoteAccessManager.ACTION_REVOKE) { putExtra(RemoteAccessManager.EXTRA_DEVICE_ID, device.id) } },
    )
}

/**
 * App-wide owner confirmation for pairing and provider-key changes requested by a paired
 * computer. Shown on any screen; the supervisor also posts a notification.
 */
@Composable
fun RemoteAccessConfirmationHost() {
    val context = LocalContext.current
    val state by rememberRemoteAccessState()
    val request = state.pending.firstOrNull() ?: return
    fun decide(allow: Boolean) = sendRemoteAccess(context, RemoteAccessManager.ACTION_DECIDE) {
        putExtra(RemoteAccessManager.EXTRA_REQUEST_ID, request.id)
        putExtra(RemoteAccessManager.EXTRA_ALLOW, allow)
    }
    AlertDialog(
        onDismissRequest = { /* an explicit choice is required */ },
        containerColor = MaterialTheme.colorScheme.surfaceContainer,
        shape = RoundedCornerShape(20.dp),
        title = {
            Text(
                text = if (request.kind == "pair") "Pair ${request.deviceName}?" else "Change a provider key?",
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(request.detail, style = MaterialTheme.typography.bodyMedium)
                if (request.kind == "pair") {
                    Text(
                        "Scopes: ${request.scopes.joinToString(", ")}",
                        style = MaterialTheme.typography.labelLarge,
                        fontFamily = JetBrainsMonoFamily,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        "Only allow a computer you just ran pa pair on.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    Text(
                        "The key is validated with the provider, then stored in Android Keystore. It is never shown again.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        confirmButton = { PaButton(label = "Allow", onClick = { decide(true) }, kind = PaButtonKind.ASK, height = 48.dp) },
        dismissButton = { PaButton(label = "Deny", onClick = { decide(false) }, kind = PaButtonKind.TEXT, height = 48.dp) },
    )
}
