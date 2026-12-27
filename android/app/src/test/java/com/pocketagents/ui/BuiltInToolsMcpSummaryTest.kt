package com.pocketagents.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class BuiltInToolsMcpSummaryTest {

    @Test
    fun `mcpServersSummary returns None yet when no custom servers attached`() {
        val servers = listOf(
            McpServerInfo(id = "git-id", name = "git", enabled = true),
            McpServerInfo(id = "search-id", name = "web-search", enabled = true),
        )
        // Attached only bundled git
        val summary = BuiltInTools.mcpServersSummary(servers, setOf("git-id"))
        assertEquals("None yet", summary)
    }

    @Test
    fun `mcpServersSummary formats attached custom servers with tool count`() {
        val servers = listOf(
            McpServerInfo(id = "git-id", name = "git", enabled = true),
            McpServerInfo(id = "dw-id", name = "deepwiki", enabled = true, allowedTools = listOf("read_wiki", "search_wiki")),
            McpServerInfo(id = "jira-id", name = "jira", enabled = true, allowedTools = listOf("get_issue")),
        )
        val summary = BuiltInTools.mcpServersSummary(servers, setOf("dw-id", "jira-id"))
        assertEquals("deepwiki · 2 tools, jira · 1 tool", summary)
    }
}
