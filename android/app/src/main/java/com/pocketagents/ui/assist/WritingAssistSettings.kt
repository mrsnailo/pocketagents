package com.pocketagents.ui.assist

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.pocketagents.R
import com.pocketagents.assist.AssistActivity
import com.pocketagents.assist.AssistClient
import com.pocketagents.assist.WritingAssistPrefs
import com.pocketagents.assist.WritingAssistService
import com.pocketagents.ui.ModelCatalog
import com.pocketagents.ui.ProviderModels
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.components.PaSwitchItem
import com.pocketagents.ui.components.SectionHeader
import org.json.JSONObject

/** One choice on the Writing model page. [json] is what the runtime stores as `assist.model`. */
data class AssistModelChoice(val id: String, val label: String, val sub: String, val json: JSONObject, val usable: Boolean, val provider: String? = null)

/**
 * Settings › Writing assist (design/PocketAgents — Mobile UI Prototype.html). Holds the
 * runtime connection for the model page and "Test and use", plus the phone-side switches.
 */
class WritingAssistSettingsState(private val context: Context) {
    val prefs = WritingAssistPrefs(context)
    var enabled by mutableStateOf(prefs.enabled)
    var menu by mutableStateOf(prefs.menu)
    var bubble by mutableStateOf(prefs.bubble && prefs.accessibilityServiceOn())
    var serviceOn by mutableStateOf(prefs.accessibilityServiceOn())
    var modelLabel by mutableStateOf(prefs.modelLabel)
    var savedModelId by mutableStateOf<String?>(null)
    var catalog by mutableStateOf<List<ProviderModels>>(emptyList())
    var draft by mutableStateOf<AssistModelChoice?>(null)
    var checking by mutableStateOf(false)
    var message by mutableStateOf<String?>(null)
    var hiddenVersion by mutableIntStateOf(0)

    private val client = AssistClient(context)
    private var testId: String? = null
    private var pendingSave: AssistModelChoice? = null

    init {
        client.onFrame = { type, payload ->
            when (type) {
                "models.list" -> catalog = ModelCatalog.parse(payload)
                "config.value" -> if (payload.optString("key") == "assist.model") {
                    savedModelId = payload.optString("value").takeIf { it.isNotBlank() && it != "null" }?.let { idOf(JSONObject(it)) }
                }
                "config.set" -> if (payload.optString("key") == "assist.model") {
                    val choice = pendingSave
                    pendingSave = null
                    checking = false
                    if (payload.optBoolean("ok") && choice != null) {
                        savedModelId = choice.id
                        modelLabel = choice.label
                        prefs.modelLabel = choice.label
                        draft = null
                        message = "${choice.label} answered. Ready to use."
                    } else {
                        message = "Could not save the model: ${payload.optJSONObject("error")?.optString("message") ?: "unknown error"}"
                    }
                }
            }
        }
        client.listener = object : AssistClient.Listener {
            override fun onWaking() { message = "Waking PocketAgents…" }
            override fun onDelta(requestId: String, delta: String) {}
            override fun onDone(requestId: String, ok: Boolean, errorCode: String?, errorMessage: String?, truncated: Boolean, provider: String?, model: String?) {
                if (requestId != testId) return
                val choice = pendingSave ?: return
                if (ok) {
                    client.send("config.set", JSONObject().put("key", "assist.model").put("value_json", choice.json.toString()).put("changed_by", "owner"))
                } else {
                    checking = false
                    pendingSave = null
                    message = "${choice.label} did not answer${errorMessage?.let { ": $it" } ?: "."} Nothing changed."
                }
            }
        }
        refresh()
    }

    fun refresh() {
        client.send("models.list", JSONObject())
        client.send("config.get", JSONObject().put("key", "assist.model"))
        serviceOn = prefs.accessibilityServiceOn()
        bubble = prefs.bubble && serviceOn
    }

    fun close() = client.close()

    fun choices(): List<AssistModelChoice> {
        val groups = listOf(
            AssistModelChoice("group:@fast", "Fast group", "Your Fast order, with fallback", JSONObject().put("group", "@fast"), true),
            AssistModelChoice("group:@reasoning", "Pro group", "Slower, better at long rewrites", JSONObject().put("group", "@reasoning"), true),
        )
        val models = catalog.flatMap { p ->
            p.models.map { m ->
                AssistModelChoice(
                    id = "${p.id}:${m.id}", label = "${m.name} · ${p.name}",
                    sub = if (p.keyless) "${p.name} · free, no key" else if (m.free) "${p.name} · free" else p.name,
                    json = JSONObject().put("provider", p.id).put("model", m.id),
                    usable = p.keyless || p.hasKey, provider = p.id,
                )
            }
        }
        return groups + models
    }

    fun test(choice: AssistModelChoice) {
        if (checking) return
        checking = true
        message = null
        pendingSave = choice
        testId = client.rewrite("fix", "This is a short tset sentence.", null, choice.json)
    }

    fun toggleEnabled(on: Boolean) {
        if (on && modelLabel == null) return
        enabled = on
        prefs.enabled = on
        if (!on) { bubble = false }
    }

    fun toggleMenu(on: Boolean) { menu = on; prefs.menu = on }

    fun toggleBubble(on: Boolean) { bubble = on; prefs.bubble = on }

    companion object {
        fun idOf(json: JSONObject): String? =
            json.optString("group").takeIf { it.isNotBlank() }?.let { "group:$it" }
                ?: json.optString("provider").takeIf { it.isNotBlank() }?.let { "$it:${json.optString("model")}" }

        fun openAccessibilitySettings(context: Context) {
            val component = ComponentName(context, WritingAssistService::class.java).flattenToString()
            val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
                putExtra(":settings:fragment_args_key", component)
                putExtra(":settings:show_fragment_args", Bundle().apply { putString(":settings:fragment_args_key", component) })
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
        }

        fun openAppDetails(context: Context) {
            context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }
}

@Composable
fun rememberWritingAssistSettings(): WritingAssistSettingsState {
    val context = LocalContext.current
    val state = remember { WritingAssistSettingsState(context.applicationContext) }
    val owner = LocalLifecycleOwner.current
    DisposableEffect(owner) {
        val observer = LifecycleEventObserver { _, e -> if (e == Lifecycle.Event.ON_RESUME) state.refresh() }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer); state.close() }
    }
    return state
}

/** Settings › Writing assist. */
@Composable
fun WritingAssistPage(state: WritingAssistSettingsState, onOpen: (String) -> Unit) {
    val context = LocalContext.current
    var testText by rememberSaveable { mutableStateOf("hey can u send me teh report by tmrw") }
    LaunchedEffect(Unit) { state.refresh() }
    val tryIt = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        if (r.resultCode == Activity.RESULT_OK) r.data?.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.let { testText = it.toString() }
    }
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("Improve, rephrase or fix what you type in any app. Your text goes to the model you pick only when you tap.",
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            PaSwitchItem(headline = "Writing assist", checked = state.enabled, onToggle = state::toggleEnabled, index = 0, count = 2,
                supporting = if (state.modelLabel == null) "Pick a model first" else if (state.enabled) "On" else "Off",
                enabled = state.modelLabel != null)
            PaListItem(headline = "Model", supporting = state.modelLabel ?: "Not set · needed to turn on", index = 1, count = 2,
                leading = { Icon(painterResource(R.drawable.ms_bolt), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                trailing = { Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                onClick = { onOpen("assist-model") })
        }
        if (state.modelLabel == null) {
            Surface(color = com.pocketagents.ui.theme.LocalPaColors.current.askContainer, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Choose which model rewrites your text. Free models work without a key.",
                        style = MaterialTheme.typography.bodyMedium, color = com.pocketagents.ui.theme.LocalPaColors.current.onAskContainer)
                    PaButton(label = "Pick a model", onClick = { onOpen("assist-model") }, kind = PaButtonKind.ASK, height = 48.dp)
                }
            }
        }
        SectionHeader("How it shows up")
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            PaSwitchItem(headline = "Text selection menu", checked = state.menu, onToggle = state::toggleMenu, index = 0, count = 3,
                supporting = "Select text › PocketAgents. No extra permission.", enabled = state.enabled)
            PaSwitchItem(headline = "Floating button", checked = state.bubble, index = 1, count = 3, enabled = state.enabled,
                supporting = if (state.serviceOn) "Next to the text field you are typing in" else "Uses Android Accessibility. Asks first.",
                onToggle = { on -> if (on && !state.serviceOn) onOpen("assist-access") else state.toggleBubble(on) })
            PaListItem(headline = "Hidden in", supporting = "${state.prefs.hiddenPackages.size} apps · password managers and authenticators by default",
                index = 2, count = 3, enabled = state.enabled,
                trailing = { Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                onClick = { onOpen("assist-apps") })
        }
        SectionHeader("Try it")
        OutlinedTextField(value = testText, onValueChange = { testText = it }, label = { Text("Test field") }, modifier = Modifier.fillMaxWidth())
        PaButton(label = "Improve this text", kind = PaButtonKind.TONAL, height = 48.dp, enabled = state.enabled,
            leadingIcon = { Icon(painterResource(R.drawable.ms_stylus_note), contentDescription = null) },
            onClick = {
                tryIt.launch(Intent(context, AssistActivity::class.java).setAction(Intent.ACTION_PROCESS_TEXT).putExtra(Intent.EXTRA_PROCESS_TEXT, testText))
            })
        Text("Text leaves the phone only when you tap, and only to the model above. Password, PIN, one-time-code and card fields never show the button. Nothing you type is stored or logged. Long-press the floating button to hide it in an app.",
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/**
 * Settings › Writing assist › Writing model. Tapping a usable model tests it with one short
 * sentence and saves it only if it answers, so a broken model can never be turned on.
 */
@Composable
fun WritingAssistModelPage(state: WritingAssistSettingsState, onOpenProviders: () -> Unit) {
    var query by remember { mutableStateOf("") }
    var expanded by remember { mutableStateOf(setOf<String>()) }
    val choices = state.choices().filter { it.usable }
    val q = query.trim().lowercase()
    val matches = if (q.isEmpty()) choices else choices.filter { it.label.lowercase().contains(q) || it.sub.lowercase().contains(q) }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Tap a model to test it with one short sentence and use it. Short, fast models work best for rewriting.",
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        val status = when {
            state.checking -> "Checking ${state.draft?.label ?: "the model"}…"
            state.message != null -> state.message
            state.modelLabel != null -> "Using ${state.modelLabel}"
            else -> null
        }
        status?.let {
            Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth()) {
                Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(12.dp))
            }
        }
        OutlinedTextField(value = query, onValueChange = { query = it }, singleLine = true, label = { Text("Search models") }, modifier = Modifier.fillMaxWidth())
        val groups = matches.filter { it.id.startsWith("group:") }
        val byProvider = matches.filter { !it.id.startsWith("group:") }.groupBy { it.provider.orEmpty() }
        if (groups.isNotEmpty()) ModelSection(state, "Follow a model group", groups)
        byProvider.forEach { (provider, list) ->
            val open = q.isNotEmpty() || provider in expanded
            ModelSection(state, list.first().sub.substringBefore(" ·"), if (open) list else list.take(3))
            if (!open && list.size > 3) {
                PaButton(label = "Show all ${list.size}", kind = PaButtonKind.TEXT, height = 48.dp, onClick = { expanded = expanded + provider })
            }
        }
        if (state.catalog.isEmpty()) Text("Loading the model list…", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        PaListItem(headline = "More models need a provider key", supporting = "Add one in Settings › Models",
            trailing = { Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
            onClick = onOpenProviders)
    }
}

@Composable
private fun ModelSection(state: WritingAssistSettingsState, title: String, list: List<AssistModelChoice>) {
    SectionHeader(title)
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        list.forEachIndexed { i, c ->
            val selected = c.id == state.savedModelId
            val checking = state.checking && state.draft?.id == c.id
            PaListItem(headline = c.label.substringBefore(" · ").ifBlank { c.label }, supporting = if (checking) "Checking…" else c.sub, index = i, count = list.size,
                leading = { Icon(painterResource(if (selected) R.drawable.ms_radio_button_checked else R.drawable.ms_radio_button_unchecked),
                    contentDescription = if (selected) "In use" else null, tint = MaterialTheme.colorScheme.primary) },
                enabled = !state.checking,
                onClick = { if (!selected) { state.draft = c; state.test(c) } })
        }
    }
}

/** Prominent disclosure before Android's Accessibility settings (and the sideload "restricted settings" step). */
@Composable
fun WritingAssistAccessPage(state: WritingAssistSettingsState, onBack: () -> Unit) {
    val context = LocalContext.current
    LaunchedEffect(Unit) { state.refresh() }
    LaunchedEffect(state.serviceOn) { if (state.serviceOn) { state.toggleBubble(true); onBack() } }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Show a writing button in other apps", style = MaterialTheme.typography.titleMedium)
        Text("PocketAgents uses Android Accessibility to notice which text field you are typing in and show a small button next to it.",
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        listOf(
            "Reads a field only when you tap the button",
            "Sends the text only to the model you picked",
            "Never on password, PIN, one-time-code or card fields",
            "Nothing you type is stored or logged",
            "Turn it off any time here or in Android settings",
        ).forEach { line ->
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(painterResource(R.drawable.ms_check_circle), contentDescription = null, tint = MaterialTheme.colorScheme.primary)
                Text(line, style = MaterialTheme.typography.bodyMedium)
            }
        }
        SectionHeader("Android asks twice for apps installed from a file")
        Text("1. App info › ⋮ (top right) › Allow restricted settings, then confirm.\n2. Accessibility › PocketAgents writing assist › turn on.\n3. Come back here.",
            style = MaterialTheme.typography.bodyMedium)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
            PaButton(label = "Not now", onClick = onBack, kind = PaButtonKind.TEXT, height = 48.dp)
            PaButton(label = "App info", onClick = { WritingAssistSettingsState.openAppDetails(context) }, kind = PaButtonKind.OUTLINED, height = 48.dp)
            PaButton(label = "Agree and open settings", onClick = { WritingAssistSettingsState.openAccessibilitySettings(context) }, height = 48.dp)
        }
    }
}

/** Apps where the floating button stays hidden (seen apps + defaults). */
@Composable
fun WritingAssistAppsPage(state: WritingAssistSettingsState) {
    val context = LocalContext.current
    val pm = context.packageManager
    @Suppress("UNUSED_VARIABLE") val version = state.hiddenVersion
    val hidden = state.prefs.hiddenPackages
    val installed = (state.prefs.seenPackages + hidden).distinct().mapNotNull { pkg ->
        try { pkg to pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString() } catch (_: Exception) { null }
    }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("The floating button stays away from apps you switch off here. Apps appear once you have typed in them.",
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (installed.isEmpty()) Text("No apps yet.", style = MaterialTheme.typography.bodyMedium)
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            installed.forEachIndexed { i, (pkg, label) ->
                PaSwitchItem(headline = label, checked = pkg !in hidden, index = i, count = installed.size,
                    supporting = if (pkg in WritingAssistPrefs.DEFAULT_HIDDEN) "Hidden by default" else null,
                    onToggle = { show -> state.prefs.setHidden(pkg, !show); state.hiddenVersion++ })
            }
        }
    }
}
