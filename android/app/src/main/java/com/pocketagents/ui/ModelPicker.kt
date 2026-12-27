package com.pocketagents.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import org.json.JSONObject
import java.util.Locale

data class ModelOption(val id: String, val name: String, val free: Boolean)

data class ProviderModels(
    val id: String,
    val name: String,
    val keyless: Boolean,
    val hasKey: Boolean,
    val models: List<ModelOption>,
    val error: String? = null,
)

/** The agent's pinned model (`config_json.model`, design §3.8). */
data class PinnedModel(val provider: String, val model: String) {
    /** "kilo · nemotron-3-nano…" — long ids are shortened for the settings note. */
    val label: String get() = "$provider · ${if (model.length > 28) model.take(27) + "…" else model}"

    fun toJson(): JSONObject = JSONObject().put("provider", provider).put("model", model)

    companion object {
        fun fromConfig(config: JSONObject): PinnedModel? {
            val o = config.optJSONObject("model") ?: return null
            val provider = o.optString("provider").takeIf { it.isNotBlank() } ?: return null
            val model = o.optString("model").takeIf { it.isNotBlank() } ?: return null
            return PinnedModel(provider, model)
        }
    }
}

object ModelCatalog {
    fun parse(payload: JSONObject): List<ProviderModels> {
        val arr = payload.optJSONArray("providers") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { index ->
            val p = arr.optJSONObject(index) ?: return@mapNotNull null
            val id = p.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val models = p.optJSONArray("models")
            ProviderModels(
                id = id,
                name = p.optString("name").ifBlank { id },
                keyless = p.optBoolean("keyless", false),
                hasKey = p.optBoolean("hasKey", false),
                models = (0 until (models?.length() ?: 0)).mapNotNull { m ->
                    val o = models?.optJSONObject(m) ?: return@mapNotNull null
                    val modelId = o.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    ModelOption(modelId, o.optString("name").ifBlank { modelId }, o.optBoolean("free", false))
                },
                error = p.optString("error").takeIf { it.isNotBlank() && it != "null" },
            )
        }
    }

    /**
     * Picker sections: keyless providers first, then providers with a key; providers
     * that are neither are not usable and are left out. A keyless provider without a
     * key (Kilo, OpenCode) only offers its free models: its paid ones need a key.
     * Input order is kept within each tier. A query matches the model id/name or the
     * provider id/name; a provider with no matching models is hidden while searching.
     */
    fun sections(providers: List<ProviderModels>, query: String): List<ProviderModels> {
        val usable = (providers.filter { it.keyless } + providers.filter { !it.keyless && it.hasKey })
            .map { if (it.keyless && !it.hasKey) it.copy(models = it.models.filter { m -> m.free }) else it }
            .filter { it.models.isNotEmpty() || it.error != null }
        val q = query.trim().lowercase(Locale.ROOT)
        if (q.isEmpty()) return usable
        return usable.mapNotNull { provider ->
            val providerMatch = provider.id.lowercase(Locale.ROOT).contains(q) || provider.name.lowercase(Locale.ROOT).contains(q)
            val models = if (providerMatch) provider.models else provider.models.filter {
                it.id.lowercase(Locale.ROOT).contains(q) || it.name.lowercase(Locale.ROOT).contains(q)
            }
            if (models.isEmpty()) null else provider.copy(models = models)
        }
    }
}

/** Bottom sheet listing provider models with search (design §4.2). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ModelPickerSheet(
    providers: List<ProviderModels>,
    loading: Boolean,
    error: String?,
    selected: PinnedModel?,
    onSelect: (PinnedModel) -> Unit,
    onRetry: () -> Unit,
    onDismiss: () -> Unit,
) {
    var query by remember { mutableStateOf("") }
    val sections = remember(providers, query) { ModelCatalog.sections(providers, query) }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            Text("Choose a model", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(bottom = 4.dp))
            Text(
                "The agent uses this model first and falls back to its group if the model is unavailable.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                singleLine = true,
                leadingIcon = { Icon(painterResource(R.drawable.ms_search), contentDescription = null) },
                placeholder = { Text("Search models") },
                modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp),
            )
            when {
                loading && providers.isEmpty() -> Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator()
                }
                error != null && providers.isEmpty() -> Column(Modifier.fillMaxWidth().padding(vertical = 16.dp)) {
                    Text(error, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = onRetry) { Text("Try again") }
                }
                sections.isEmpty() -> Text(
                    if (query.isBlank()) "No providers are ready. Add a provider key in Settings." else "No models match “$query”.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(vertical = 16.dp),
                )
                else -> LazyColumn(Modifier.fillMaxWidth().heightIn(max = 520.dp), contentPadding = PaddingValues(bottom = 24.dp)) {
                    sections.forEach { provider ->
                        item(key = "h-${provider.id}") {
                            Row(Modifier.fillMaxWidth().padding(top = 12.dp, bottom = 4.dp, start = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(provider.name, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary,
                                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                Text(if (provider.keyless && !provider.hasKey) "Free, no key" else "Your key",
                                    style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                            }
                            provider.error?.let {
                                Text("Could not load models: $it", style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(start = 4.dp, bottom = 4.dp))
                            }
                        }
                        items(provider.models, key = { "m-${provider.id}-${it.id}" }) { model ->
                            val isSelected = selected?.provider == provider.id && selected.model == model.id
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 48.dp)
                                    .clickable(role = Role.RadioButton) { onSelect(PinnedModel(provider.id, model.id)) }
                                    .semantics { this.selected = isSelected }
                                    .padding(horizontal = 4.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                RadioButton(selected = isSelected, onClick = null)
                                Column(Modifier.weight(1f)) {
                                    Text(model.name, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                    if (model.name != model.id) {
                                        Text(model.id, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                }
                                if (model.free) {
                                    Text("Free", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
