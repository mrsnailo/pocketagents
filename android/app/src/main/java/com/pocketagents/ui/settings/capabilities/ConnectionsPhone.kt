package com.pocketagents.ui.settings.capabilities

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.pocketagents.R
import com.pocketagents.connections.CalendarPrefs
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.components.PaSwitchItem
import com.pocketagents.ui.components.WavyProgress

/** Calendar row text on Connections (prototype pConnections). */
fun calendarSummary(state: CalendarPrefs.State): String = when {
    !state.read -> "Off"
    state.write -> "Reads events, asks before changes"
    else -> "Reads events"
}

fun mailSummary(mail: MailUiState): String = if (mail.connected) mail.address else "Gmail with an app password"

private fun calendarPermissions(write: Boolean): Array<String> =
    if (write) arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR) else arrayOf(Manifest.permission.READ_CALENDAR)

private fun hasPermissions(context: Context, permissions: Array<String>): Boolean =
    permissions.all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

/** The "On this phone" rows of Connections. */
@Composable
fun ConnectionsPhoneRows(mail: MailUiState, onOpenCalendar: () -> Unit, onOpenMail: () -> Unit) {
    val context = LocalContext.current
    val calendar = remember { CalendarPrefs.get(context) }
    PaListGroup {
        PaListItem(
            headline = "Calendar",
            supporting = calendarSummary(calendar),
            index = 0,
            count = 2,
            onClick = onOpenCalendar,
            leading = { Icon(painterResource(R.drawable.ms_calendar_month), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
            trailing = { Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
        )
        PaListItem(
            headline = "Mail",
            supporting = if (mail.loaded) mailSummary(mail) else "Gmail with an app password",
            index = 1,
            count = 2,
            onClick = onOpenMail,
            leading = { Icon(painterResource(R.drawable.ms_mail), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
            trailing = { Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
        )
    }
}

/**
 * Settings › Connections › Calendar (prototype pConnCalendar). The switches live on the
 * phone only; turning one on asks for the Android permission it needs first.
 */
@Composable
fun CalendarConnectionPage() {
    val context = LocalContext.current
    var prefs by remember { mutableStateOf(CalendarPrefs.get(context)) }
    var denied by remember { mutableStateOf(false) }
    var wanted by remember { mutableStateOf<CalendarPrefs.State?>(null) }
    // Bumped whenever Android may have changed the permission (dialog answered, back from settings).
    var permissionChecks by remember { mutableIntStateOf(0) }
    LifecycleResumeEffect(Unit) {
        permissionChecks++
        onPauseOrDispose { }
    }
    val apply = { next: CalendarPrefs.State ->
        CalendarPrefs.set(context, next)
        prefs = CalendarPrefs.get(context)
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val next = wanted
        wanted = null
        permissionChecks++
        if (next != null && result.values.all { it } && hasPermissions(context, calendarPermissions(next.write))) {
            denied = false
            apply(next)
        } else {
            denied = true
        }
    }
    val request = { next: CalendarPrefs.State ->
        val needed = calendarPermissions(next.write)
        if (!next.read || hasPermissions(context, needed)) {
            denied = false
            apply(next)
        } else {
            wanted = next
            launcher.launch(needed)
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        PaListGroup {
            PaSwitchItem(
                headline = "Read events",
                supporting = "Agents can look up what is on your calendars",
                checked = prefs.read,
                onToggle = { on -> request(CalendarPrefs.State(read = on, write = on && prefs.write)) },
                index = 0,
                count = 2,
            )
            PaSwitchItem(
                headline = "Add and change events",
                supporting = "Every change asks you first",
                checked = prefs.write,
                enabled = prefs.read,
                onToggle = { on -> request(prefs.copy(write = on)) },
                index = 1,
                count = 2,
            )
        }
        // The switch can be on while Android took the permission back (revoked in settings, reinstall).
        val missing = permissionChecks >= 0 && prefs.read && !hasPermissions(context, calendarPermissions(prefs.write))
        if (missing && !denied) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "The calendar permission is off, so agents cannot use the calendar.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.weight(1f),
                )
                PaButton("Allow", { request(prefs) }, kind = PaButtonKind.TONAL)
            }
        }
        if (denied) {
            CapMessage(null, "The calendar permission was not given. Allow it in Android settings › Apps › PocketAgents › Permissions.") { denied = false }
        }
        CapNote("Uses the calendars already on this phone, including Google calendars synced to it. Nothing is sent anywhere except to the model you chat with.")
        if (!prefs.read) CapNote("Turning it on asks for the calendar permission.")
        CapNote("Give Calendar to an agent in its settings › Built-in tools.")
    }
}

/** Settings › Connections › Mail (prototype pConnMail). */
@Composable
fun MailConnectionPage(
    state: CapabilitiesUiState,
    onConnect: (address: String, password: String, imap: String, smtp: String) -> Unit,
    onDisconnect: () -> Unit,
    onDismissMessage: () -> Unit,
    onRetry: () -> Unit,
) {
    val context = LocalContext.current
    val mail = state.mail
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        CapConnectionStrip(state.connection, onRetry, "Mail")
        CapMessage(mail.notice, mail.error, onDismissMessage)
        if (mail.connected) {
            Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.secondaryContainer, modifier = Modifier.fillMaxWidth()) {
                Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Top) {
                    Icon(painterResource(R.drawable.ms_check_circle), contentDescription = null, tint = MaterialTheme.colorScheme.onSecondaryContainer)
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("Connected", style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSecondaryContainer)
                        Text("${mail.address} · ${mail.imapHost}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSecondaryContainer)
                    }
                }
            }
            PaListGroup {
                PaListItem(
                    headline = "Read and search mail",
                    supporting = "Read only",
                    index = 0,
                    count = 2,
                    leading = { Icon(painterResource(R.drawable.ms_visibility), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                )
                PaListItem(
                    headline = "Send mail",
                    supporting = "Every message asks you first",
                    index = 1,
                    count = 2,
                    leading = { Icon(painterResource(R.drawable.ms_edit), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                )
            }
            CapNote("The app password is stored encrypted on this phone and never shown again. Give Mail to an agent in its settings › Built-in tools.")
            Row(Modifier.fillMaxWidth().padding(top = 8.dp)) {
                PaButton("Disconnect and delete password", onDisconnect, kind = PaButtonKind.DANGER, enabled = state.connected && !mail.busy)
            }
            return@Column
        }

        var address by rememberSaveable { mutableStateOf("") }
        // Never saved in instance state: the password lives only while the page is open.
        var password by remember { mutableStateOf("") }
        var servers by rememberSaveable { mutableStateOf(false) }
        var imap by rememberSaveable { mutableStateOf("") }
        var smtp by rememberSaveable { mutableStateOf("") }
        val busy = mail.busy

        CapNote("Gmail works with an app password: a 16-letter password Google makes for one app. It needs 2-Step Verification on your Google account.")
        OutlinedTextField(
            value = address,
            onValueChange = { address = it },
            label = { Text("Email address") },
            placeholder = { Text("you@gmail.com") },
            singleLine = true,
            enabled = !busy,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            label = { Text("App password") },
            placeholder = { Text("16 letters") },
            singleLine = true,
            enabled = !busy,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
            supportingText = { Text("Stored encrypted on this phone. Never your normal Google password.") },
            modifier = Modifier.fillMaxWidth(),
        )
        PaListGroup {
            val count = if (servers) 1 else 2
            PaListItem(
                headline = "Create an app password",
                supporting = "Opens your Google account",
                index = 0,
                count = count,
                onClick = {
                    runCatching {
                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://myaccount.google.com/apppasswords")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    }
                },
                leading = { Icon(painterResource(R.drawable.ms_open_in_new), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
            )
            if (!servers) {
                PaListItem(
                    headline = "Another mail service",
                    supporting = "Set the IMAP and SMTP servers",
                    index = 1,
                    count = count,
                    onClick = { servers = true },
                    leading = { Icon(painterResource(R.drawable.ms_dns), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                )
            }
        }
        if (servers) {
            CapSection("Mail servers")
            OutlinedTextField(
                value = imap,
                onValueChange = { imap = it },
                label = { Text("IMAP server") },
                placeholder = { Text("imap.example.com") },
                singleLine = true,
                enabled = !busy,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                supportingText = { Text("Port 993 with TLS. Add :port for another one.") },
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = smtp,
                onValueChange = { smtp = it },
                label = { Text("SMTP server") },
                placeholder = { Text("smtp.example.com") },
                singleLine = true,
                enabled = !busy,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                supportingText = { Text("Port 465 with TLS, or :587 with STARTTLS.") },
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (busy) WavyProgress(Modifier.fillMaxWidth())
        Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.End) {
            PaButton(
                if (busy) "Checking…" else "Check and save",
                { onConnect(address, password, if (servers) imap else "", if (servers) smtp else "") },
                enabled = state.connected && !busy,
            )
        }
    }
}
