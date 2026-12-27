package com.pocketagents.ui.settings.capabilities

import com.pocketagents.ui.FakeTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectionsTest {
    private val notion = CONNECTION_APPS.first { it.id == "notion" }

    private fun row(id: String, name: String, url: String, auth: String = "oauth", signedIn: Boolean = false, enabled: Boolean = true) =
        McpServerRowUi(id = id, name = name, kind = "remote", transport = "streamable_http", url = url, enabled = enabled, auth = auth, hasToken = false, signedIn = signedIn)

    @Test
    fun `directory has the first five apps over HTTPS with unique ids`() {
        assertEquals(listOf("notion", "linear", "sentry", "stripe", "asana"), CONNECTION_APPS.map { it.id })
        assertTrue(CONNECTION_APPS.all { it.url.startsWith("https://") && checkMcpLink(it.url) is McpLinkCheck.Remote })
        assertEquals("https://mcp.notion.com/mcp", notion.url)
        assertEquals("https://mcp.linear.app/mcp", CONNECTION_APPS[1].url)
    }

    @Test
    fun `status follows the stored server matched by address`() {
        assertEquals(ConnectionStatus.NOT_CONNECTED, connectionStatus(notion, emptyList()))
        assertEquals(ConnectionStatus.NOT_CONNECTED, connectionStatus(notion, listOf(row("1", "Notion", "https://other.test/mcp"))))
        // Renamed by the owner, trailing slash, other case: still the same server.
        assertEquals(ConnectionStatus.NEEDS_SIGN_IN, connectionStatus(notion, listOf(row("1", "Work wiki", "https://MCP.notion.com/mcp/"))))
        assertEquals(ConnectionStatus.CONNECTED, connectionStatus(notion, listOf(row("1", "Notion", notion.url, signedIn = true))))
        assertEquals(ConnectionStatus.OFF, connectionStatus(notion, listOf(row("1", "Notion", notion.url, signedIn = true, enabled = false))))
        assertEquals(ConnectionStatus.CONNECTED, connectionStatus(notion, listOf(row("1", "Notion", notion.url, auth = "token"))))
    }

    @Test
    fun `server name avoids one already in use`() {
        assertEquals("Notion", connectionServerName(notion, emptyList()))
        assertEquals("Notion 2", connectionServerName(notion, listOf(row("1", "notion", "https://x.test/mcp"))))
        assertEquals("Notion 3", connectionServerName(notion, listOf(row("1", "Notion", "https://x.test/mcp"), row("2", "Notion 2", "https://y.test/mcp"))))
    }

    @Test
    fun `aggregator links are recognised by host only`() {
        assertEquals("zapier", aggregatorFor("https://mcp.zapier.com/api/mcp/s/abc")?.id)
        assertEquals("composio", aggregatorFor("https://mcp.composio.dev/partner/x")?.id)
        assertEquals("zapier", aggregatorFor("https://zapier.com/mcp")?.id)
        assertNull(aggregatorFor("https://notzapier.com/mcp"))
        assertNull(aggregatorFor("https://example.com/zapier.com"))
        assertNull(aggregatorFor("not a url"))
        assertNull(aggregatorFor(null))
        assertTrue(aggregatorPrivacyNote(CONNECTION_AGGREGATORS[0]).contains("pass through"))
    }

    // ------------------------------------------------------------ view model

    private fun connected(): Pair<CapabilitiesViewModel, FakeTransport> {
        val t = FakeTransport()
        val vm = CapabilitiesViewModel.createForTest(t)
        vm.connect()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray()))
        return vm to t
    }

    private fun serverJson(id: String, signedIn: Boolean) = JSONObject()
        .put("id", id).put("name", "Notion").put("kind", "remote").put("transport", "streamable_http")
        .put("url", notion.url).put("enabled", true).put("auth", "oauth").put("hasToken", false).put("signedIn", signedIn)
        .put("allowedTools", JSONArray())

    @Test
    fun `connect stores the server with browser sign-in and starts it`() {
        val (vm, t) = connected()
        vm.connectApp(notion)
        assertEquals(setOf("notion"), vm.state.value.connecting)
        val upsert = t.last("mcp.upsert")!!.payload
        assertEquals("Notion", upsert.getString("name"))
        assertEquals(notion.url, upsert.getString("url"))
        assertEquals("oauth", upsert.getString("auth"))
        // A second tap while it is being added does nothing.
        vm.connectApp(notion)
        assertEquals(1, t.sent.count { it.type == "mcp.upsert" })

        vm.handleFrame("mcp.server_upserted", JSONObject().put("ok", true).put("serverId", "m1"))
        assertTrue(vm.state.value.connecting.isEmpty())
        assertEquals("m1", t.last("mcp.oauth.start")!!.payload.getString("serverId"))
        // The add-server page was not involved.
        assertEquals(McpAddPhase.IDLE, vm.state.value.mcpAdd.phase)
    }

    @Test
    fun `connect on a stored server only signs in again`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(serverJson("m7", signedIn = false))))
        vm.connectApp(notion)
        assertNull(t.last("mcp.upsert"))
        assertEquals("m7", t.last("mcp.oauth.start")!!.payload.getString("serverId"))
    }

    @Test
    fun `a refused add shows why and clears the busy state`() {
        val (vm, t) = connected()
        vm.connectApp(notion)
        vm.handleFrame("mcp.server_upserted", JSONObject().put("ok", false).put("error", "MCP_URL_INVALID"))
        assertTrue(vm.state.value.connecting.isEmpty())
        assertTrue(vm.state.value.mcpError!!.startsWith("Couldn't add Notion"))
        assertNull(t.last("mcp.oauth.start"))
    }

    @Test
    fun `connect while offline explains instead of sending`() {
        val t = FakeTransport()
        val vm = CapabilitiesViewModel.createForTest(t)
        vm.connectApp(notion)
        assertNull(t.last("mcp.upsert"))
        assertTrue(vm.state.value.mcpError != null)
    }
}
