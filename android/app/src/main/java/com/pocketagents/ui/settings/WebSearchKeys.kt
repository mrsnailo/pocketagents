package com.pocketagents.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.pocketagents.assist.AssistClient
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListItem
import org.json.JSONObject

/** Web search engines that take a key, with where to get one. */
private val SEARCH_ENGINES = listOf(
    Triple("brave", "Brave Search", "api-dashboard.search.brave.com"),
    Triple("tavily", "Tavily", "app.tavily.com"),
)

/**
 * Settings › Built-in tools › Web search › Keys. A key is checked by the runtime with one real
 * search (`search_key.test`) and saved only if that search returns results; every agent with
 * Web search on uses it on its next search. Keys are never shown again after saving.
 */
@Composable
fun WebSearchKeysSection() {
    val context = LocalContext.current
    var brave by remember { mutableStateOf(false) }
    var tavily by remember { mutableStateOf(false) }
    var engine by remember { mutableStateOf<String?>(null) }
    var editing by remember { mutableStateOf<String?>(null) }
    var key by remember { mutableStateOf("") }
    var testing by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    val client = remember { AssistClient(context.applicationContext) }

    fun applyStatus(s: JSONObject) {
        brave = s.optBoolean("brave"); tavily = s.optBoolean("tavily"); engine = s.optString("engine").ifBlank { null }
    }
    DisposableEffect(client) {
        client.onFrame = { type, payload ->
            when (type) {
                "search_key.status" -> applyStatus(payload)
                "search_key.tested" -> {
                    testing = false
                    if (payload.optBoolean("ok")) {
                        payload.optJSONObject("status")?.let(::applyStatus)
                        message = "Key checked with a real search and saved. Agents with Web search on use it now."
                        editing = null
                        key = ""
                    } else {
                        message = payload.optJSONObject("error")?.optString("message") ?: "The key could not be checked. It was not saved."
                    }
                }
            }
        }
        client.send("search_key.status", JSONObject())
        onDispose { client.close() }
    }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Keys", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
        Text(
            engine?.let { "Agents search with ${SEARCH_ENGINES.firstOrNull { e -> e.first == it }?.second ?: "DuckDuckGo"} right now." }
                ?: "DuckDuckGo works without a key. A Brave or Tavily key gives better results.",
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            SEARCH_ENGINES.forEachIndexed { i, (id, label, site) ->
                val saved = if (id == "brave") brave else tavily
                PaListItem(
                    headline = label,
                    supporting = if (saved) "Key saved and checked" else "No key · get one at $site",
                    index = i, count = SEARCH_ENGINES.size,
                    trailing = {
                        if (saved) PaButton(label = "Remove", kind = PaButtonKind.DANGER_OUTLINED, height = 48.dp, onClick = {
                            client.send("search_key.remove", JSONObject().put("provider", id)); message = "$label key removed."
                        })
                    },
                    onClick = { editing = id; key = ""; message = null },
                )
            }
        }
        val editingId = editing
        if (editingId != null) {
            val label = SEARCH_ENGINES.first { it.first == editingId }.second
            OutlinedTextField(
                value = key, onValueChange = { key = it.trim() }, singleLine = true,
                label = { Text("$label API key") },
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrect = false),
                modifier = Modifier.fillMaxWidth(),
            )
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                PaButton(label = "Cancel", kind = PaButtonKind.TEXT, height = 48.dp, onClick = { editing = null; key = "" })
                PaButton(label = if (testing) "Checking…" else "Test and save", height = 48.dp, enabled = key.isNotBlank() && !testing, onClick = {
                    testing = true
                    message = null
                    client.send("search_key.test", JSONObject().put("provider", editingId).put("apiKey", key).put("save", true))
                })
            }
            Text("We run one real search with the key. It is saved only if that search works.",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        message?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
    }
}
