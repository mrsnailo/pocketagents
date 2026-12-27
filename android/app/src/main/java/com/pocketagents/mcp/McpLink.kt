package com.pocketagents.mcp

import java.net.URI

/**
 * Parsed form of an MCP server add-from-link input (settings-skills-mcp-spec §4.2).
 * Pure Kotlin — no Android framework, JVM-testable.
 */
sealed class McpLink {
    object Invalid : McpLink()
    data class HttpsUrl(val url: String, val transport: String = "AUTO") : McpLink()
    data class Smithery(val serverId: String) : McpLink()
    data class GithubRepo(val owner: String, val repo: String) : McpLink()
    data class McpRegistry(val entryId: String) : McpLink()
}

/**
 * Parses a user-pasted MCP server link into a [McpLink].
 *
 * Accepted (per spec §4.2):
 *   - https://...         → remote, transport AUTO (Streamable HTTP then SSE); /sse path → SSE
 *   - http://...          → rejected: HTTPS ONLY
 *   - smithery.ai/server/<id> → hosted endpoint with token auth
 *   - github.com/o/r      → stdio server running on the paired server
 *   - MCP Registry entry  → remotes[] endpoint, else stdio package on paired server
 */
fun parseMcpLink(input: String): McpLink {
    val trimmed = input.trim()
    if (trimmed.isBlank()) return McpLink.Invalid

    val lower = trimmed.lowercase()
    if (lower.startsWith("http://")) {
        return McpLink.Invalid // HTTPS only; plain http is blocked
    }

    if (lower.startsWith("https://")) {
        try {
            val uri = URI(trimmed)
            val host = uri.host
            if (host.isNullOrBlank()) {
                return McpLink.Invalid
            }
            // Check if it's a known service with https:// prefix
            val path = uri.path ?: ""
            if (host == "smithery.ai") {
                val smMatch = Regex("^/server/(@?[^/?#]+(?:/[^/?#]+)?)/?$").find(path)
                if (smMatch != null) {
                    return McpLink.Smithery(serverId = smMatch.groupValues[1])
                }
            } else if (host == "github.com") {
                val ghSegments = path.split("/").filter { it.isNotEmpty() }
                if (ghSegments.size == 2) {
                    return McpLink.GithubRepo(owner = ghSegments[0], repo = ghSegments[1])
                }
            }
            val transport = if (lower.contains("/sse")) "SSE" else "AUTO"
            return McpLink.HttpsUrl(url = trimmed, transport = transport)
        } catch (_: Exception) {
            return McpLink.Invalid
        }
    }

    // Smithery: smithery.ai/server/<id>
    val smithery = Regex("^smithery\\.ai/server/(@?[^/?#]+(?:/[^/?#]+)?)$").find(trimmed)
    if (smithery != null) {
        return McpLink.Smithery(serverId = smithery.groupValues[1])
    }

    // GitHub repo → stdio on the paired server
    val github = Regex("^github\\.com/([^/?#]+)/([^/?#]+)$").find(trimmed)
    if (github != null) {
        return McpLink.GithubRepo(owner = github.groupValues[1], repo = github.groupValues[2])
    }

    // MCP Registry entry (opaque identifier)
    val registry = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$").find(trimmed)
    if (registry != null && trimmed.contains(".")) {
        return McpLink.McpRegistry(entryId = trimmed)
    }

    return McpLink.Invalid
}
