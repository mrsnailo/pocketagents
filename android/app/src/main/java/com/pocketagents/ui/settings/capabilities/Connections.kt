package com.pocketagents.ui.settings.capabilities

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import java.net.URI

/** An app the owner can connect with one tap: a remote MCP server that signs in by browser. */
data class ConnectionApp(
    val id: String,
    val name: String,
    val about: String,
    val url: String,
    /** streamable_http | sse */
    val transport: String = "streamable_http",
)

/** Servers that accept any client (dynamic registration); checked against their metadata 2026-11. */
val CONNECTION_APPS = listOf(
    ConnectionApp("notion", "Notion", "Search and edit pages", "https://mcp.notion.com/mcp"),
    ConnectionApp("linear", "Linear", "Read and update issues", "https://mcp.linear.app/mcp"),
    ConnectionApp("sentry", "Sentry", "Read errors and stack traces", "https://mcp.sentry.dev/mcp"),
    ConnectionApp("stripe", "Stripe", "Look up customers and payments", "https://mcp.stripe.com"),
    ConnectionApp("asana", "Asana", "Read and update tasks", "https://mcp.asana.com/sse", transport = "sse"),
)

/** A service that runs other apps' tools on its own servers. */
data class ConnectionAggregator(val id: String, val name: String, val domain: String, val placeholder: String)

val CONNECTION_AGGREGATORS = listOf(
    ConnectionAggregator("zapier", "Zapier", "zapier.com", "https://mcp.zapier.com/api/mcp/…"),
    ConnectionAggregator("composio", "Composio", "composio.dev", "https://mcp.composio.dev/…"),
)

/** The aggregator behind [url], if any: its data passes through a third party and is labelled. */
fun aggregatorFor(url: String?): ConnectionAggregator? {
    val host = runCatching { URI(url.orEmpty().trim()).host }.getOrNull()?.lowercase() ?: return null
    return CONNECTION_AGGREGATORS.firstOrNull { host == it.domain || host.endsWith(".${it.domain}") }
}

fun aggregatorPrivacyNote(a: ConnectionAggregator): String =
    "${a.name} runs these tools on its own servers. Your data and the sign-ins you give ${a.name} pass through it, not only this phone."

private fun sameAddress(a: String?, b: String): Boolean =
    a != null && a.trim().trimEnd('/').equals(b.trimEnd('/'), ignoreCase = true)

/** The stored server for [app], matched by address (the owner may have renamed it). */
fun connectionServer(app: ConnectionApp, servers: List<McpServerRowUi>): McpServerRowUi? =
    servers.firstOrNull { it.isRemote && sameAddress(it.url, app.url) }

enum class ConnectionStatus { NOT_CONNECTED, NEEDS_SIGN_IN, CONNECTED, OFF }

fun connectionStatus(app: ConnectionApp, servers: List<McpServerRowUi>): ConnectionStatus {
    val row = connectionServer(app, servers) ?: return ConnectionStatus.NOT_CONNECTED
    return when {
        row.auth == "oauth" && !row.signedIn -> ConnectionStatus.NEEDS_SIGN_IN
        !row.enabled -> ConnectionStatus.OFF
        else -> ConnectionStatus.CONNECTED
    }
}

/** A free server name for [app]: its own name, or "Name 2" when the owner already used it. */
fun connectionServerName(app: ConnectionApp, servers: List<McpServerRowUi>): String {
    if (servers.none { it.name.equals(app.name, ignoreCase = true) }) return app.name
    var n = 2
    while (servers.any { it.name.equals("${app.name} $n", ignoreCase = true) }) n += 1
    return "${app.name} $n"
}

@Composable
internal fun AggregatorPrivacyCard(a: ConnectionAggregator) {
    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.tertiaryContainer, modifier = Modifier.fillMaxWidth()) {
        Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Top) {
            Icon(painterResource(R.drawable.ms_shield), contentDescription = null, tint = MaterialTheme.colorScheme.onTertiaryContainer)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("Goes through ${a.name}", style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onTertiaryContainer)
                Text(aggregatorPrivacyNote(a), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onTertiaryContainer)
            }
        }
    }
}

@Composable
fun ConnectionsPage(
    state: CapabilitiesUiState,
    onConnect: (ConnectionApp) -> Unit,
    onOpenServer: (String) -> Unit,
    onOpenAccounts: () -> Unit,
    onAddCustom: (ConnectionAggregator?) -> Unit,
    onDismissMessage: () -> Unit,
    onRetry: () -> Unit,
    phoneRows: (@Composable () -> Unit)? = null,
) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        CapConnectionStrip(state.connection, onRetry, "Connections")
        CapMessage(state.mcpNotice, state.mcpError, onDismissMessage)
        CapNote("Connect an app and agents get its tools. Sign-in opens in your browser; what comes back is stored encrypted on this phone.")

        CapSection("Apps")
        PaListGroup {
            val count = CONNECTION_APPS.size + 1
            CONNECTION_APPS.forEachIndexed { index, app ->
                val row = connectionServer(app, state.servers)
                val status = connectionStatus(app, state.servers)
                val busy = app.id in state.connecting || (row != null && row.id in state.mcpBusy)
                PaListItem(
                    headline = app.name,
                    supporting = app.about,
                    meta = when (status) {
                        ConnectionStatus.NOT_CONNECTED -> runCatching { URI(app.url).host }.getOrNull() ?: app.url
                        ConnectionStatus.NEEDS_SIGN_IN -> "Needs sign-in"
                        ConnectionStatus.CONNECTED -> "Connected"
                        ConnectionStatus.OFF -> "Turned off"
                    },
                    index = index,
                    count = count,
                    onClick = row?.let { { onOpenServer(it.id) } },
                    leading = { Icon(painterResource(R.drawable.ms_cloud), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                    trailing = {
                        when (status) {
                            ConnectionStatus.NOT_CONNECTED -> PaButton("Connect", { onConnect(app) }, kind = PaButtonKind.TONAL, enabled = state.connected && state.serversLoaded && !busy)
                            ConnectionStatus.NEEDS_SIGN_IN -> PaButton("Sign in", { onConnect(app) }, kind = PaButtonKind.TONAL, enabled = state.connected && !busy)
                            else -> Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    },
                )
            }
            PaListItem(
                headline = "GitHub",
                supporting = "Repositories, pull requests and issues",
                meta = "Under Accounts",
                index = count - 1,
                count = count,
                onClick = onOpenAccounts,
                leading = { Icon(painterResource(R.drawable.ms_code), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                trailing = { Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
            )
        }

        if (phoneRows != null) {
            CapSection("On this phone")
            phoneRows()
        }

        CapSection("Something else")
        PaListGroup {
            val count = CONNECTION_AGGREGATORS.size + 1
            PaListItem(
                headline = "Custom MCP server",
                supporting = "Paste an HTTPS address",
                index = 0,
                count = count,
                enabled = state.connected,
                onClick = { onAddCustom(null) },
                leading = { Icon(painterResource(R.drawable.ms_add_link), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                trailing = { Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
            )
            CONNECTION_AGGREGATORS.forEachIndexed { i, a ->
                PaListItem(
                    headline = a.name,
                    supporting = "Paste your ${a.name} MCP link",
                    meta = "Data passes through ${a.name}",
                    index = i + 1,
                    count = count,
                    enabled = state.connected,
                    onClick = { onAddCustom(a) },
                    leading = { Icon(painterResource(R.drawable.ms_hub), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                    trailing = { Icon(painterResource(R.drawable.ms_chevron_right), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                )
            }
        }
        CapNote("Slack is not here yet: it only accepts apps from its own marketplace.")
    }
}
