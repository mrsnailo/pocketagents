package com.pocketagents.mcp

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class McpLinkTest {

    @Test
    fun `https mcp url parses as HttpsUrl with AUTO transport`() {
        val link = parseMcpLink("https://mcp.example.com/mcp")
        assertTrue(link is McpLink.HttpsUrl)
        val u = link as McpLink.HttpsUrl
        assertEquals("https://mcp.example.com/mcp", u.url)
        assertEquals("AUTO", u.transport)
    }

    @Test
    fun `https url ending with sse is SSE transport`() {
        val link = parseMcpLink("https://mcp.example.com/sse")
        assertTrue(link is McpLink.HttpsUrl)
        assertEquals("SSE", (link as McpLink.HttpsUrl).transport)
    }

    @Test
    fun `plain http is rejected`() {
        assertTrue(parseMcpLink("http://mcp.example.com/mcp") is McpLink.Invalid)
    }

    @Test
    fun `malformed https is rejected`() {
        assertTrue(parseMcpLink("https://") is McpLink.Invalid)
        assertTrue(parseMcpLink("https:///no-host") is McpLink.Invalid)
    }

    @Test
    fun `smithery page parses as Smithery`() {
        val link = parseMcpLink("smithery.ai/server/server-abc")
        assertTrue(link is McpLink.Smithery)
        assertEquals("server-abc", (link as McpLink.Smithery).serverId)

        val linkHttps = parseMcpLink("https://smithery.ai/server/server-abc")
        assertTrue(linkHttps is McpLink.Smithery)
        assertEquals("server-abc", (linkHttps as McpLink.Smithery).serverId)
    }

    @Test
    fun `github repo parses as GithubRepo`() {
        val link = parseMcpLink("github.com/o/r")
        assertTrue(link is McpLink.GithubRepo)
        val g = link as McpLink.GithubRepo
        assertEquals("o", g.owner)
        assertEquals("r", g.repo)

        val linkHttps = parseMcpLink("https://github.com/o/r")
        assertTrue(linkHttps is McpLink.GithubRepo)
        val gHttps = linkHttps as McpLink.GithubRepo
        assertEquals("o", gHttps.owner)
        assertEquals("r", gHttps.repo)
    }

    @Test
    fun `mcp registry entry parses as McpRegistry`() {
        val link = parseMcpLink("mcp.registry.example")
        assertTrue(link is McpLink.McpRegistry)
        assertEquals("mcp.registry.example", (link as McpLink.McpRegistry).entryId)
    }

    @Test
    fun `garbage is rejected`() {
        assertTrue(parseMcpLink("not-a-link") is McpLink.Invalid)
        assertTrue(parseMcpLink("") is McpLink.Invalid)
        assertTrue(parseMcpLink("   ") is McpLink.Invalid)
        assertTrue(parseMcpLink("ftp://example.com") is McpLink.Invalid)
    }
}
