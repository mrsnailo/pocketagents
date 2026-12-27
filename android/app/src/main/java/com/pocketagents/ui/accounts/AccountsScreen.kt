package com.pocketagents.ui.accounts

import androidx.compose.foundation.background
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pocketagents.R

const val GITHUB_PAT_URL = "https://github.com/settings/personal-access-tokens/new"

/** GitHub's install flow for the PocketAgents app (no installation yet). */
const val GITHUB_APP_INSTALL_URL = "https://github.com/apps/pocketagent-app/installations/new"

/**
 * The owner's installed GitHub Apps; "Configure" next to PocketAgent App picks its repositories.
 * The install flow above redirects an existing installation through the app's setup URL (a 404).
 */
const val GITHUB_APP_REPOS_URL = "https://github.com/settings/installations"

/** Settings › Connections & abilities › Git accounts. Owns its view model for the lifetime of the page. */
@Composable
fun SettingsAccountsPage() {
    val context = LocalContext.current
    val vm = remember { AccountsViewModel.create(context) }
    DisposableEffect(vm) {
        vm.connect()
        onDispose { vm.disconnect() }
    }
    val state by vm.state.collectAsStateWithLifecycle()
    AccountsContent(
        state = state,
        onStartGithub = vm::startGithubSignIn,
        onCancelGithub = vm::cancelGithubSignIn,
        onAddToken = vm::addToken,
        onClearTokenResult = vm::clearTokenResult,
        onDisconnect = vm::disconnectAccount,
        onSaveClientId = vm::saveGithubClientId,
        onDismissError = vm::dismissError,
        onReconnect = vm::connect,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AccountsContent(
    state: AccountsUiState,
    onStartGithub: () -> Unit,
    onCancelGithub: () -> Unit,
    onAddToken: (host: String?, username: String?, token: String, email: String?, testUrl: String?) -> Unit,
    onClearTokenResult: () -> Unit,
    onDisconnect: (String) -> Unit,
    onSaveClientId: (String) -> Unit,
    onDismissError: () -> Unit,
    onReconnect: () -> Unit,
) {
    var showGithubSheet by rememberSaveable { mutableStateOf(false) }
    var showHostSheet by rememberSaveable { mutableStateOf(false) }
    var confirmHost by rememberSaveable { mutableStateOf<String?>(null) }
    val connected = state.connection == "connected"

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text(
            text = "Sign in once and agents can clone, fetch and push over HTTPS. Tokens stay in the Android Keystore and are never shown again.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        if (!connected) {
            Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHighest, modifier = Modifier.fillMaxWidth()) {
                Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (state.connection == "connecting") {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        Text("Starting your agents…", style = MaterialTheme.typography.bodyMedium)
                    } else {
                        Text("Your agents are not running yet. Retry to manage accounts.", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                        TextButton(onClick = onReconnect) { Text("Retry") }
                    }
                }
            }
        }

        state.error?.let { message ->
            Row(
                Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(message, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                TextButton(onClick = onDismissError) { Text("Dismiss") }
            }
        }

        Text(
            text = "Connected accounts",
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
            modifier = Modifier.semantics { heading() },
        )
        if (state.loaded && state.accounts.isEmpty()) {
            Text("No accounts yet. Connect GitHub or add another git host.", style = MaterialTheme.typography.bodyMedium)
        } else if (!state.loaded && connected) {
            Text("Loading accounts…", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (state.accounts.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                state.accounts.forEach { account ->
                    AccountCard(
                        account = account,
                        removing = account.host in state.removing,
                        enabled = connected,
                        onDisconnect = { confirmHost = account.host },
                    )
                }
            }
        }

        FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val github = state.github
            if (github == null || github.status != "connected") {
                Button(onClick = { onClearTokenResult(); showGithubSheet = true; onStartGithub() }, enabled = connected) {
                    Text(if (github == null) "Connect GitHub" else "Reconnect GitHub")
                }
            }
            OutlinedButton(onClick = { onClearTokenResult(); showHostSheet = true }, enabled = connected) {
                Icon(painterResource(R.drawable.ms_add), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
                Spacer(Modifier.width(8.dp))
                Text("Add git host")
            }
        }

        GithubAppSection(configured = state.githubClientIdConfigured, saving = state.clientIdSaving, enabled = connected, onSave = onSaveClientId)
    }

    confirmHost?.let { host ->
        val account = state.accounts.firstOrNull { it.host == host }
        AlertDialog(
            onDismissRequest = { confirmHost = null },
            title = { Text("Disconnect ${account?.handle ?: host}?") },
            text = { Text("The token is deleted from this phone. Agents lose access to $host until you connect again.") },
            confirmButton = {
                TextButton(
                    onClick = { confirmHost = null; onDisconnect(host) },
                    colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
                ) { Text("Disconnect") }
            },
            dismissButton = { TextButton(onClick = { confirmHost = null }) { Text("Cancel") } },
        )
    }

    if (showGithubSheet) {
        GithubSignInSheet(
            state = state,
            onRetry = onStartGithub,
            onSubmitToken = { token -> onAddToken("github.com", null, token, null, null) },
            onDismiss = {
                showGithubSheet = false
                onCancelGithub()
                onClearTokenResult()
            },
        )
    }
    if (showHostSheet) {
        AddHostSheet(
            token = state.token,
            onSubmit = onAddToken,
            onDismiss = {
                showHostSheet = false
                onClearTokenResult()
            },
        )
    }
}

private fun accountKind(account: GitAccountUi): String = when {
    account.isGithub && account.kind == "github_app" -> "GitHub App"
    account.isGithub -> "Personal access token"
    account.verified -> "Token checked"
    else -> "Token not checked"
}

@Composable
private fun AccountCard(account: GitAccountUi, removing: Boolean, enabled: Boolean, onDisconnect: () -> Unit) {
    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerLow, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(start = 16.dp, end = 8.dp, top = 12.dp, bottom = 4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                AccountAvatar(account.initial)
                Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
                    Text(account.handle, style = MaterialTheme.typography.titleSmall)
                    Text(
                        "${account.host} · ${accountKind(account)}",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    account.email?.takeIf { account.isDefault || !account.isGithub }?.let {
                        Text("Commits as $it", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Text(
                        account.statusWord,
                        style = MaterialTheme.typography.labelMedium,
                        color = if (account.status == "connected") MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
                    )
                }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                if (removing) {
                    CircularProgressIndicator(Modifier.padding(12.dp).size(20.dp), strokeWidth = 2.dp)
                } else {
                    TextButton(onClick = onDisconnect, enabled = enabled) { Text("Disconnect") }
                    if (account.isGithub && account.status == "connected") {
                        // The GitHub app sees only the repositories the owner gives it; this is where they add more.
                        val uriHandler = LocalUriHandler.current
                        FilledTonalButton(
                            onClick = { runCatching { uriHandler.openUri(GITHUB_APP_REPOS_URL) } },
                            enabled = enabled,
                            modifier = Modifier.padding(start = 8.dp, end = 4.dp).heightIn(min = 48.dp),
                        ) { Text("Choose repositories") }
                    }
                }
            }
            if (account.isGithub && account.status == "connected") {
                Text(
                    "Agents see only the repositories you give the PocketAgents app. Choose repositories opens GitHub: tap Configure next to PocketAgent App, add or remove repositories and save.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(end = 8.dp, bottom = 12.dp),
                )
            }
        }
    }
}

@Composable
private fun AccountAvatar(initial: String, size: Int = 40) {
    Box(
        modifier = Modifier.size(size.dp).clip(CircleShape).background(MaterialTheme.colorScheme.primaryContainer),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = initial,
            style = if (size > 48) MaterialTheme.typography.headlineMedium else MaterialTheme.typography.titleMedium,
            color = MaterialTheme.colorScheme.onPrimaryContainer,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

@Composable
private fun GithubAppSection(configured: Boolean, saving: Boolean, enabled: Boolean, onSave: (String) -> Unit) {
    var expanded by rememberSaveable { mutableStateOf(false) }
    var clientId by rememberSaveable { mutableStateOf("") }
    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerLow, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("GitHub App", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = if (configured) "Client id set. Connect GitHub uses device sign-in." else "No client id. Connect GitHub falls back to a personal access token.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                TextButton(onClick = { expanded = !expanded }) { Text(if (expanded) "Close" else if (configured) "Change" else "Set") }
            }
            if (expanded) {
                OutlinedTextField(
                    value = clientId,
                    onValueChange = { clientId = it.trim() },
                    label = { Text("Client id") },
                    placeholder = { Text("Iv23li…") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = enabled && !saving,
                )
                Text(
                    "From your GitHub App settings (Developer settings → GitHub Apps) with Device Flow enabled. The client id is public; no client secret is needed.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                val clearing = clientId.isEmpty() && configured
                Button(onClick = { onSave(clientId); expanded = false }, enabled = enabled && !saving && (clientId.length >= 4 || clearing)) {
                    Text(if (saving) "Saving…" else if (clearing) "Remove client id" else "Save client id")
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun GithubSignInSheet(
    state: AccountsUiState,
    onRetry: () -> Unit,
    onSubmitToken: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var useToken by rememberSaveable { mutableStateOf(false) }
    val device = state.device
    val tokenMode = useToken || device.needsToken
    val tokenSaved = state.token.savedHost == "github.com"

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheetState) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 24.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding()
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text("Connect GitHub", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.semantics { heading() })
            when {
                device.phase == DevicePhase.CONNECTED || tokenSaved -> ConnectedBlock(
                    login = device.login ?: state.token.savedLogin ?: state.github?.login.orEmpty(),
                    displayName = device.displayName ?: state.github?.displayName,
                    onDone = onDismiss,
                )
                tokenMode -> GithubTokenBlock(
                    explainMissingApp = device.needsToken,
                    token = state.token,
                    onSubmit = onSubmitToken,
                )
                else -> DeviceCodeBlock(device = device, onRetry = onRetry)
            }
            if (!tokenMode && device.phase != DevicePhase.CONNECTED && !tokenSaved) {
                TextButton(onClick = { useToken = true }) { Text("Use a personal access token instead") }
            }
        }
    }
}

@Composable
private fun DeviceCodeBlock(device: DeviceFlowUi, onRetry: () -> Unit) {
    val clipboard = LocalClipboardManager.current
    val uriHandler = LocalUriHandler.current
    var copied by remember(device.userCode) { mutableStateOf(false) }
    when (device.phase) {
        DevicePhase.IDLE, DevicePhase.STARTING -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            Text("Contacting GitHub…", style = MaterialTheme.typography.bodyLarge)
        }
        DevicePhase.WAITING, DevicePhase.SAVING -> {
            Text("Open GitHub and enter this code to approve PocketAgents.", style = MaterialTheme.typography.bodyMedium)
            Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHigh, modifier = Modifier.fillMaxWidth()) {
                Row(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = device.userCode.orEmpty(),
                        fontFamily = FontFamily.Monospace,
                        style = MaterialTheme.typography.headlineLarge,
                        fontWeight = FontWeight.SemiBold,
                        letterSpacing = 2.sp,
                        modifier = Modifier.weight(1f).semantics { contentDescription = "Code ${device.userCode.orEmpty().toList().joinToString(" ")}" },
                    )
                    IconButton(onClick = {
                        clipboard.setText(AnnotatedString(device.userCode.orEmpty()))
                        copied = true
                    }) {
                        Icon(painterResource(if (copied) R.drawable.ms_check else R.drawable.ms_content_copy), contentDescription = if (copied) "Code copied" else "Copy code")
                    }
                }
            }
            Button(onClick = { uriHandler.openUri(device.verificationUri ?: "https://github.com/login/device") }, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                Text("Open GitHub")
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            ) {
                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                Text(
                    if (device.phase == DevicePhase.SAVING) "Approved. Saving to secure storage…" else "Waiting for approval on GitHub…",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        DevicePhase.EXPIRED, DevicePhase.DENIED, DevicePhase.ERROR -> {
            Text(
                device.error ?: "GitHub sign-in failed.",
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodyLarge,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
            if (!device.needsToken) Button(onClick = onRetry) { Text("Try again") }
        }
        DevicePhase.CONNECTED -> Unit
    }
}

@Composable
private fun GithubTokenBlock(explainMissingApp: Boolean, token: TokenFormUi, onSubmit: (String) -> Unit) {
    val uriHandler = LocalUriHandler.current
    var value by remember { mutableStateOf("") }
    if (explainMissingApp) {
        Text(
            "Device sign-in needs a GitHub App client id, and none is set. Use a fine-grained personal access token instead (or set the client id under GitHub App).",
            style = MaterialTheme.typography.bodyMedium,
        )
    }
    Text(
        "Create a fine-grained token for the repositories agents should use, with Contents and Pull requests set to Read and write. Metadata (read) is included automatically.",
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    OutlinedButton(onClick = { uriHandler.openUri(GITHUB_PAT_URL) }) { Text("Create a token on GitHub") }
    OutlinedTextField(
        value = value,
        onValueChange = { value = it },
        label = { Text("Personal access token") },
        placeholder = { Text("github_pat_…") },
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        singleLine = true,
        isError = token.error != null,
        supportingText = token.error?.let { { Text(it, color = MaterialTheme.colorScheme.error) } },
        modifier = Modifier.fillMaxWidth(),
        enabled = !token.submitting,
    )
    SubmitButton(
        submitting = token.submitting,
        enabled = value.isNotBlank(),
        label = "Check and save",
        onClick = {
            val t = value.trim()
            value = "" // never keep a pasted secret in UI state longer than needed
            onSubmit(t)
        },
    )
}

@Composable
private fun ConnectedBlock(login: String, displayName: String?, onDone: () -> Unit) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        modifier = Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
    ) {
        AccountAvatar((displayName?.firstOrNull() ?: login.firstOrNull() ?: '?').uppercase(), size = 56)
        Column {
            Text("Connected as @$login", style = MaterialTheme.typography.titleLarge)
            displayName?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
    Button(onClick = onDone, modifier = Modifier.fillMaxWidth()) { Text("Done") }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddHostSheet(
    token: TokenFormUi,
    onSubmit: (host: String?, username: String?, token: String, email: String?, testUrl: String?) -> Unit,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var host by rememberSaveable { mutableStateOf("") }
    var username by rememberSaveable { mutableStateOf("") }
    var email by rememberSaveable { mutableStateOf("") }
    var testUrl by rememberSaveable { mutableStateOf("") }
    var secret by remember { mutableStateOf("") }
    val saved = token.savedHost != null && token.savedHost != "github.com"
    LaunchedEffect(saved) { if (saved) onDismiss() }

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheetState) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 24.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding()
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Add git host", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.semantics { heading() })
            Text(
                "GitLab, Gitea, Bitbucket or a self-hosted server. HTTPS only; SSH remotes are not supported.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedTextField(value = host, onValueChange = { host = it.trim() }, label = { Text("Host") }, placeholder = { Text("gitlab.com") },
                singleLine = true, modifier = Modifier.fillMaxWidth(), enabled = !token.submitting,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
            OutlinedTextField(value = username, onValueChange = { username = it.trim() }, label = { Text("Username") },
                singleLine = true, modifier = Modifier.fillMaxWidth(), enabled = !token.submitting)
            OutlinedTextField(
                value = secret,
                onValueChange = { secret = it },
                label = { Text("Token or app password") },
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                enabled = !token.submitting,
            )
            OutlinedTextField(value = email, onValueChange = { email = it.trim() }, label = { Text("Commit email (optional)") },
                singleLine = true, modifier = Modifier.fillMaxWidth(), enabled = !token.submitting,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email))
            OutlinedTextField(
                value = testUrl,
                onValueChange = { testUrl = it.trim() },
                label = { Text("Test repository URL (optional)") },
                placeholder = { Text("https://gitlab.com/you/repo.git") },
                supportingText = { Text("Checked with git ls-remote before saving.") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                enabled = !token.submitting,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            )
            token.error?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            }
            SubmitButton(
                submitting = token.submitting,
                enabled = host.isNotBlank() && username.isNotBlank() && secret.isNotBlank(),
                label = if (testUrl.isBlank()) "Save" else "Check and save",
                onClick = {
                    val t = secret.trim()
                    secret = ""
                    onSubmit(host, username, t, email, testUrl)
                },
            )
        }
    }
}

@Composable
private fun SubmitButton(submitting: Boolean, enabled: Boolean, label: String, onClick: () -> Unit) {
    Button(onClick = onClick, enabled = enabled && !submitting, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
        if (submitting) {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
            Spacer(Modifier.width(8.dp))
            Text("Checking…")
        } else {
            Text(label)
        }
    }
}
