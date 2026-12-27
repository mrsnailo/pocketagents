package com.pocketagents.ui.settings.capabilities

import com.pocketagents.ui.FakeTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CapabilitiesViewModelTest {

    private val token = "tok-secret-9a7c"

    private fun connected(): Pair<CapabilitiesViewModel, FakeTransport> {
        val t = FakeTransport()
        val vm = CapabilitiesViewModel.createForTest(t)
        vm.connect()
        vm.handleFrame("agents.list", JSONObject().put("agents", JSONArray()
            .put(JSONObject().put("id", "a1").put("name", "Scout"))
            .put(JSONObject().put("id", "a2").put("name", "Writer"))))
        return vm to t
    }

    private fun skillJson(id: String, name: String, enabled: Boolean = true, source: String = "anthropics/skills") = JSONObject()
        .put("id", id).put("name", name).put("description", "$name desc").put("source", source)
        .put("sourceRef", "main").put("enabled", enabled).put("version", 3).put("agentCount", 2)
        .put("requiredTools", JSONArray().put("web_search"))

    private fun server(id: String, name: String, enabled: Boolean = true, kind: String = "remote") = JSONObject()
        .put("id", id).put("name", name).put("kind", kind)
        .put("transport", if (kind == "bundled") "bundled_js" else "streamable_http")
        .put("url", if (kind == "bundled") JSONObject.NULL else "https://$name.test/mcp")
        .put("enabled", enabled).put("auth", "token").put("hasToken", true)
        .put("allowedTools", JSONArray().put("read_doc"))
        .put("configJson", JSONObject().put("env", JSONObject().put("API_KEY", "\${SECRET:API_KEY}")).toString())

    // ------------------------------------------------------------ connection

    @Test
    fun `ready loads agents, skills and servers`() {
        val (_, t) = connected()
        assertNotNull(t.last("agents.list"))
        assertNotNull(t.last("skills.list"))
        assertNotNull(t.last("mcp.list"))
    }

    @Test
    fun `skills list keeps runtime facts and sorts by name`() {
        val (vm, _) = connected()
        vm.handleFrame("skills.list", JSONObject().put("skills", JSONArray().put(skillJson("2", "zeta")).put(skillJson("1", "Alpha", source = "paste"))))
        val s = vm.state.value
        assertTrue(s.skillsLoaded)
        assertEquals(listOf("Alpha", "zeta"), s.skills.map { it.name })
        assertEquals(3, s.skills[1].version)
        assertEquals(2, s.skills[1].agentCount)
        assertEquals(listOf("web_search"), s.skills[1].requiredTools)
        assertEquals("Pasted", s.skills[0].sourceLabel)
        assertEquals("GitHub", s.skills[1].sourceLabel)
    }

    // ------------------------------------------------------------ add skill

    @Test
    fun `plain http and garbage links are refused before any frame`() {
        val (vm, t) = connected()
        vm.resolveSkillLink("http://github.com/o/r")
        assertEquals("Only HTTPS links work. Plain HTTP is blocked.", vm.state.value.skillAdd.error)
        vm.resolveSkillLink("not a link")
        assertTrue(vm.state.value.skillAdd.error!!.startsWith("That isn't a skill link"))
        assertNull(t.last("skills.resolve"))
    }

    @Test
    fun `resolve, auto-pick a single skill, install for chosen agents`() {
        val (vm, t) = connected()
        vm.startSkillAdd()
        vm.toggleSkillAddAgent("a2")
        vm.resolveSkillLink("anthropics/skills/skills/pdf")
        assertEquals("anthropics/skills/skills/pdf", t.last("skills.resolve")!!.payload.getString("url"))
        assertEquals(SkillAddPhase.RESOLVING, vm.state.value.skillAdd.phase)

        vm.handleFrame("skills.resolved", JSONObject().put("source", "github").put("ref", "main").put("sha", "abc1234def").put("items", JSONArray()
            .put(JSONObject().put("name", "pdf").put("description", "PDFs").put("valid", true).put("installed", false).put("requiredTools", JSONArray()).put("hasScripts", true))))
        val add = vm.state.value.skillAdd
        assertEquals(SkillAddPhase.PREVIEW, add.phase)
        assertEquals(setOf("pdf"), add.picks)

        vm.installPickedSkills()
        val install = t.last("skills.install")!!.payload
        assertEquals("github", install.getString("source"))
        assertEquals("main", install.getString("ref"))
        assertEquals("abc1234def", install.getString("sha"))
        assertEquals("pdf", install.getJSONArray("names").getString(0))
        assertEquals("a2", install.getJSONArray("agentIds").getString(0))

        val listsBefore = t.sent.count { it.type == "skills.list" }
        vm.handleFrame("skills.installed", JSONObject().put("ok", true).put("installed", JSONArray().put(JSONObject().put("skillId", "s1").put("name", "pdf").put("version", 1))))
        assertEquals(SkillAddPhase.DONE, vm.state.value.skillAdd.phase)
        assertEquals("Installed 1 skill for 1 agent", vm.state.value.skillsNotice)
        assertEquals(listsBefore + 1, t.sent.count { it.type == "skills.list" })
    }

    @Test
    fun `several skills wait for a choice and installed ones cannot be picked`() {
        val (vm, _) = connected()
        vm.resolveSkillLink("anthropics/skills")
        vm.handleFrame("skills.resolved", JSONObject().put("source", "github").put("ref", "main").put("sha", "s").put("items", JSONArray()
            .put(JSONObject().put("name", "a").put("valid", true))
            .put(JSONObject().put("name", "b").put("valid", true).put("installed", true))
            .put(JSONObject().put("name", "").put("valid", false).put("error", "SKILL_FRONTMATTER_INCOMPLETE"))
            .put(JSONObject().put("name", "c").put("valid", true))))
        assertTrue(vm.state.value.skillAdd.picks.isEmpty())
        vm.toggleSkillPick("b")
        vm.toggleSkillPick("a")
        vm.toggleSkillPick("c")
        assertEquals(setOf("a", "c"), vm.state.value.skillAdd.picks)
    }

    @Test
    fun `resolve errors become sentences and keep the link page`() {
        val (vm, _) = connected()
        vm.resolveSkillLink("o/r")
        vm.handleFrame("skills.resolved", JSONObject().put("source", "github").put("ref", "").put("items", JSONArray()).put("error", "SKILL_FETCH_HTTP: HTTP 403 for repo o/r"))
        val add = vm.state.value.skillAdd
        assertEquals(SkillAddPhase.IDLE, add.phase)
        assertTrue(add.error!!.contains("hourly limit"))
        vm.resolveSkillLink("o/r")
        vm.handleFrame("skills.resolved", JSONObject().put("source", "github").put("ref", "").put("items", JSONArray()).put("error", "SKILL_REPO_EMPTY"))
        assertEquals("No SKILL.md files were found there.", vm.state.value.skillAdd.error)
    }

    @Test
    fun `pasted SKILL md is validated locally then resolved as content`() {
        val (vm, t) = connected()
        vm.resolvePastedSkill("just some text")
        assertNull(t.last("skills.resolve"))
        assertNotNull(vm.state.value.skillAdd.error)
        vm.resolvePastedSkill("---\nname: mine\ndescription: d\n---\nbody")
        assertTrue(t.last("skills.resolve")!!.payload.getString("content").startsWith("---\nname: mine"))
    }

    @Test
    fun `install failure returns to preview with the reason`() {
        val (vm, _) = connected()
        vm.resolveSkillLink("o/r")
        vm.handleFrame("skills.resolved", JSONObject().put("source", "github").put("ref", "main").put("items", JSONArray().put(JSONObject().put("name", "a").put("valid", true))))
        vm.installPickedSkills()
        vm.handleFrame("skills.installed", JSONObject().put("ok", false).put("error", "SKILL_RESOLVE_EXPIRED"))
        assertEquals(SkillAddPhase.PREVIEW, vm.state.value.skillAdd.phase)
        assertEquals("The preview expired. Find the skill again.", vm.state.value.skillAdd.error)
    }

    // ------------------------------------------------------------ manage skills

    @Test
    fun `enable switch is optimistic and reverts on failure`() {
        val (vm, t) = connected()
        vm.handleFrame("skills.list", JSONObject().put("skills", JSONArray().put(skillJson("s1", "pdf", enabled = true))))
        vm.setSkillEnabled("s1", false)
        assertFalse(vm.state.value.skills[0].enabled)
        assertTrue("s1" in vm.state.value.skillBusy)
        assertEquals(false, t.last("skills.setEnabled")!!.payload.getBoolean("enabled"))
        vm.handleFrame("skills.enabled_changed", JSONObject().put("skillId", "s1").put("ok", false).put("error", "SKILL_NOT_FOUND"))
        assertTrue(vm.state.value.skills[0].enabled)
        assertFalse("s1" in vm.state.value.skillBusy)
        assertNotNull(vm.state.value.skillsError)
    }

    @Test
    fun `detail shows versions and agents, and drops a late frame for another skill`() {
        val (vm, t) = connected()
        vm.openSkill("s1")
        assertEquals("s1", t.last("skills.get")!!.payload.getString("skillId"))
        val other = JSONObject().put("skill", JSONObject().put("id", "s9").put("name", "x").put("version", 1)).put("versions", JSONArray()).put("agentIds", JSONArray())
        vm.handleFrame("skills.detail", other)
        assertNull(vm.state.value.skillDetail)
        vm.handleFrame("skills.detail", JSONObject()
            .put("skill", JSONObject().put("id", "s1").put("name", "pdf").put("version", 2).put("content", "---").put("enabled", true).put("source", "o/r"))
            .put("versions", JSONArray().put(JSONObject().put("version", 2).put("createdAt", 2L)).put(JSONObject().put("version", 1).put("createdAt", 1L).put("sha", "abc")))
            .put("agentIds", JSONArray().put("a1")))
        val d = vm.state.value.skillDetail!!
        assertEquals(listOf(2, 1), d.versions.map { it.version })
        assertEquals(setOf("a1"), d.agentIds)

        vm.setSkillAttached("s1", "a2", true)
        assertEquals(setOf("a1", "a2"), vm.state.value.skillDetail!!.agentIds)
        assertEquals("a2", t.last("skills.attach")!!.payload.getString("agentId"))
        val gets = t.sent.count { it.type == "skills.get" }
        vm.handleFrame("skills.attached", JSONObject().put("ok", true))
        assertEquals(gets + 1, t.sent.count { it.type == "skills.get" })

        vm.rollbackSkill("s1", 1)
        assertEquals(1, t.last("skills.rollback")!!.payload.getInt("version"))
        vm.handleFrame("skills.rolled_back", JSONObject().put("skillId", "s1").put("ok", true).put("version", 3).put("restoredVersion", 1))
        assertEquals("Restored version 1 as version 3", vm.state.value.skillsNotice)
    }

    @Test
    fun `delete removes the row and refreshes`() {
        val (vm, t) = connected()
        vm.handleFrame("skills.list", JSONObject().put("skills", JSONArray().put(skillJson("s1", "pdf"))))
        vm.deleteSkill("s1")
        assertEquals("s1", t.last("skills.delete")!!.payload.getString("skillId"))
        vm.handleFrame("skills.deleted", JSONObject().put("skillId", "s1").put("ok", true))
        assertTrue(vm.state.value.skills.isEmpty())
        assertEquals("Removed pdf", vm.state.value.skillsNotice)
    }

    @Test
    fun `update re-resolves the stored source and installs only that skill`() {
        val (vm, t) = connected()
        vm.handleFrame("skills.list", JSONObject().put("skills", JSONArray().put(skillJson("s1", "pdf"))))
        vm.checkSkillUpdate("s1")
        assertTrue(vm.state.value.skillUpdates["s1"]!!.checking)
        vm.handleFrame("skills.update_check", JSONObject().put("skillId", "s1").put("ok", true).put("updateAvailable", true).put("latestSha", "fedcba987"))
        assertEquals("fedcba9", vm.state.value.skillUpdates["s1"]!!.latest)

        vm.updateSkill("s1")
        assertEquals("anthropics/skills", t.last("skills.resolve")!!.payload.getString("url"))
        vm.handleFrame("skills.resolved", JSONObject().put("source", "github").put("ref", "main").put("sha", "fedcba987").put("items", JSONArray()
            .put(JSONObject().put("name", "other").put("valid", true))
            .put(JSONObject().put("name", "pdf").put("valid", true).put("installed", true))))
        val install = t.last("skills.install")!!.payload
        assertEquals(1, install.getJSONArray("names").length())
        assertEquals("pdf", install.getJSONArray("names").getString(0))
        assertEquals(0, install.getJSONArray("agentIds").length())
        // The add flow is untouched by an update.
        assertEquals(SkillAddPhase.IDLE, vm.state.value.skillAdd.phase)
        vm.handleFrame("skills.installed", JSONObject().put("ok", true).put("installed", JSONArray()))
        assertNull(vm.state.value.skillUpdates["s1"])
        assertTrue(vm.state.value.skillsNotice!!.startsWith("Updated pdf"))
    }

    // ------------------------------------------------------------ MCP

    @Test
    fun `server list probes enabled remote servers only`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray()
            .put(server("m1", "docs"))
            .put(server("m2", "off", enabled = false))
            .put(server("b1", "git", kind = "bundled"))))
        val probes = t.sent.filter { it.type == "mcp.probe" }.map { it.payload.getString("serverId") }
        assertEquals(listOf("m1"), probes)
        assertEquals(listOf("docs", "off"), vm.state.value.remoteServers.map { it.name })
        assertEquals(ProbeState.CHECKING, vm.state.value.probes["m1"]!!.state)
        // configJson env placeholders are kept for re-upsert; nothing secret is parsed.
        assertEquals("{\"API_KEY\":\"\${SECRET:API_KEY}\"}", vm.state.value.server("m1")!!.envJson)

        vm.handleFrame("mcp.probe_result", JSONObject().put("serverId", "m1").put("ok", false).put("error", "MCP_TOKEN_REQUIRED"))
        assertEquals("Token required. The server answered 401.", vm.state.value.probes["m1"]!!.error)
        vm.handleFrame("mcp.probe_result", JSONObject().put("serverId", "m1").put("ok", true).put("transport", "streamable_http")
            .put("tools", JSONArray().put(JSONObject().put("name", "read_doc").put("risk", "read")).put(JSONObject().put("name", "write_doc").put("risk", "maybe"))))
        val tools = vm.state.value.probes["m1"]!!.tools
        assertEquals(listOf(false, true), tools.map { it.isWrite })
    }

    @Test
    fun `test sends the token in the frame only and save needs a passing test of the same draft`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(server("b1", "git", kind = "bundled"))))
        vm.startServerAdd()
        vm.toggleServerAddAgent("a1")
        val draft = McpDraft(url = "https://mcp.deepwiki.com/mcp", name = "deepwiki", transport = "auto", auth = "token", tokenEntered = true)

        vm.saveServer(draft, token)
        assertEquals("Test the connection before saving.", vm.state.value.mcpAdd.error)
        assertNull(t.last("mcp.upsert"))

        vm.testServer(draft, token)
        val test = t.last("mcp.test")!!.payload
        assertEquals(token, test.getString("token"))
        assertEquals("auto", test.getString("transport"))
        vm.handleFrame("mcp.test_result", JSONObject().put("ok", true).put("transport", "sse").put("tools", JSONArray().put(JSONObject().put("name", "ask").put("risk", "read"))))
        assertEquals(McpAddPhase.TESTED, vm.state.value.mcpAdd.phase)

        // Editing the draft invalidates the test.
        vm.saveServer(draft.copy(url = "https://other.test/mcp"), token)
        assertEquals("Test the connection before saving.", vm.state.value.mcpAdd.error)

        vm.saveServer(draft, token)
        val upsert = t.last("mcp.upsert")!!.payload
        assertEquals("deepwiki", upsert.getString("name"))
        assertEquals("auto saves the detected transport", "sse", upsert.getString("transport"))
        assertEquals("token", upsert.getString("auth"))
        assertFalse(upsert.toString().contains(token))
        assertEquals(McpAddPhase.SAVING, vm.state.value.mcpAdd.phase)

        vm.handleFrame("mcp.server_upserted", JSONObject().put("ok", true).put("serverId", "new1").put("kind", "remote").put("transport", "sse"))
        val tokenFrame = t.last("mcp.token")!!.payload
        assertEquals("new1", tokenFrame.getString("serverId"))
        assertEquals(token, tokenFrame.getString("token"))
        assertEquals("a1", t.last("mcp.attach")!!.payload.getString("agentId"))
        assertEquals(McpAddPhase.DONE, vm.state.value.mcpAdd.phase)
        assertEquals("Added deepwiki", vm.state.value.mcpNotice)
        assertFalse("token never enters UI state", vm.state.value.toString().contains(token))

        vm.handleFrame("mcp.token_set", JSONObject().put("ok", true).put("serverId", "new1").put("hasToken", true))
        assertEquals("new1", t.last("mcp.probe")!!.payload.getString("serverId"))
    }

    @Test
    fun `names must be unique including built-in servers, and http is refused`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(server("b1", "git", kind = "bundled"))))
        assertEquals("That name is in use. Pick another.", validateServerName("GIT", vm.state.value.servers))
        vm.testServer(McpDraft(url = "http://x.test/mcp", name = "x"), "")
        assertEquals("Only HTTPS addresses work. Plain HTTP is blocked.", vm.state.value.mcpAdd.error)
        assertNull(t.last("mcp.test"))
        vm.testServer(McpDraft(url = "https://x.test/mcp", name = "x", auth = "token"), " ")
        assertNull(t.last("mcp.test"))
    }

    @Test
    fun `save failure from runtime validation is shown`() {
        val (vm, _) = connected()
        val draft = McpDraft(url = "https://x.test/mcp", name = "x")
        vm.testServer(draft, "")
        vm.handleFrame("mcp.test_result", JSONObject().put("ok", false).put("error", "MCP_TIMEOUT"))
        assertEquals(McpAddPhase.FAILED, vm.state.value.mcpAdd.phase)
        vm.saveServer(draft, "", force = true)
        vm.handleFrame("mcp.server_upserted", JSONObject().put("ok", false).put("error", "MCP_HTTPS_ONLY"))
        assertEquals(McpAddPhase.FAILED, vm.state.value.mcpAdd.phase)
        assertEquals("Only HTTPS addresses work. Plain HTTP is blocked.", vm.state.value.mcpAdd.error)
    }

    @Test
    fun `toggling a server re-upserts every stored field and reverts on failure`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(server("m1", "docs"))))
        vm.setServerEnabled("m1", false)
        val p = t.last("mcp.upsert")!!.payload
        assertEquals("m1", p.getString("id"))
        assertFalse(p.getBoolean("enabled"))
        assertEquals("token", p.getString("auth"))
        assertEquals("read_doc", p.getJSONArray("allowedTools").getString(0))
        assertEquals("{\"API_KEY\":\"\${SECRET:API_KEY}\"}", p.getString("envJson"))
        assertFalse(vm.state.value.server("m1")!!.enabled)
        vm.handleFrame("mcp.server_upserted", JSONObject().put("ok", false).put("error", "MCP_NAME_INVALID"))
        assertTrue(vm.state.value.server("m1")!!.enabled)
        assertNotNull(vm.state.value.mcpError)
    }

    @Test
    fun `tool allowlist expands from the default and never empties`() {
        assertEquals(listOf("b", "c"), nextAllowedTools(emptyList(), listOf("a", "b", "c"), "a", allow = false))
        assertEquals(emptyList<String>(), nextAllowedTools(listOf("b", "c"), listOf("a", "b", "c"), "a", allow = true))
        assertNull(nextAllowedTools(listOf("a"), listOf("a", "b"), "a", allow = false))
        assertTrue(isToolAllowed(emptyList(), "x"))
        assertFalse(isToolAllowed(listOf("a"), "x"))
    }

    @Test
    fun `agents per server come from listForAgent and attach refreshes that agent`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(server("m1", "docs")).put(server("m2", "crm"))))
        vm.openServer("m1")
        assertEquals(setOf("a1", "a2"), t.sent.filter { it.type == "mcp.listForAgent" }.map { it.payload.getString("agentId") }.toSet())
        vm.handleFrame("mcp.listForAgent_result", JSONObject().put("agentId", "a1").put("servers", JSONArray().put(server("m1", "docs"))))
        vm.handleFrame("mcp.listForAgent_result", JSONObject().put("agentId", "a2").put("servers", JSONArray()))
        assertEquals(setOf("a1"), vm.state.value.serverAgents["m1"])

        vm.setServerAttached("m1", "a2", true)
        assertEquals(setOf("a1", "a2"), vm.state.value.serverAgents["m1"])
        assertEquals("a2", t.last("mcp.attach")!!.payload.getString("agentId"))
        vm.handleFrame("mcp.attached", JSONObject().put("ok", true).put("agentId", "a2").put("serverId", "m1"))
        assertEquals("a2", t.last("mcp.listForAgent")!!.payload.getString("agentId"))
        vm.handleFrame("mcp.listForAgent_result", JSONObject().put("agentId", "a1").put("servers", JSONArray()))
        assertEquals(setOf("a2"), vm.state.value.serverAgents["m1"])
    }

    @Test
    fun `delete server removes it and its secret notice`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(server("m1", "docs"))))
        vm.deleteServer("m1")
        assertEquals("m1", t.last("mcp.delete")!!.payload.getString("serverId"))
        vm.handleFrame("mcp.deleted", JSONObject().put("ok", true))
        assertNull(vm.state.value.server("m1"))
        assertEquals("Removed docs and its stored token", vm.state.value.mcpNotice)
    }

    @Test
    fun `replacing a token sends it once and re-checks the server`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(server("m1", "docs"))))
        vm.replaceToken("m1", "  $token  ")
        assertEquals(token, t.last("mcp.token")!!.payload.getString("token"))
        assertFalse(vm.state.value.toString().contains(token))
        val probes = t.sent.count { it.type == "mcp.probe" }
        vm.handleFrame("mcp.token_set", JSONObject().put("ok", true).put("serverId", "m1"))
        assertEquals(probes + 1, t.sent.count { it.type == "mcp.probe" })
    }

    @Test
    fun `disconnect clears in-flight work with an explanation`() {
        val (vm, t) = connected()
        vm.resolveSkillLink("o/r")
        vm.testServer(McpDraft(url = "https://x.test/mcp", name = "x"), "")
        t.disconnect()
        val s = vm.state.value
        assertEquals("disconnected", s.connection)
        assertEquals(SkillAddPhase.IDLE, s.skillAdd.phase)
        assertEquals(McpAddPhase.FAILED, s.mcpAdd.phase)
        assertNotNull(s.skillAdd.error)
        vm.setSkillEnabled("s1", true)
        assertEquals(CapabilitiesViewModel.NOT_CONNECTED, vm.state.value.skillsError)
    }

    // ------------------------------------------------------------ browser sign-in

    private fun oauthServer(signedIn: Boolean) = server("m9", "notion").put("auth", "oauth").put("hasToken", false).put("signedIn", signedIn)

    @Test
    fun `sign in asks the runtime for the page and hands it to the screen once`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(oauthServer(false))))
        assertFalse(vm.state.value.server("m9")!!.signedIn)

        vm.signIn("m9")
        assertEquals("m9", t.last("mcp.oauth.start")!!.payload.getString("serverId"))
        assertTrue("m9" in vm.state.value.mcpBusy)

        vm.handleFrame("mcp.oauth.started", JSONObject().put("ok", true).put("serverId", "m9").put("authorizationUrl", "https://auth.test/authorize?state=s"))
        assertEquals(McpOAuthLaunch("m9", "https://auth.test/authorize?state=s"), vm.state.value.oauthLaunch)
        assertFalse("m9" in vm.state.value.mcpBusy)
        vm.oauthLaunched(true)
        assertNull(vm.state.value.oauthLaunch)
        assertNull(vm.state.value.mcpError)
    }

    @Test
    fun `a sign-in the runtime cannot start or the phone cannot open says why`() {
        val (vm, _) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(oauthServer(false))))
        vm.signIn("m9")
        vm.handleFrame("mcp.oauth.started", JSONObject().put("ok", false).put("serverId", "m9").put("error", "MCP_OAUTH_REGISTRATION_UNSUPPORTED"))
        assertNull(vm.state.value.oauthLaunch)
        assertTrue(vm.state.value.mcpError!!.contains("Use a token instead"))
        assertFalse("m9" in vm.state.value.mcpBusy)

        vm.oauthLaunched(false)
        assertEquals("No browser could open the sign-in page.", vm.state.value.mcpError)
    }

    @Test
    fun `a finished sign-in reloads the server and checks it, a failed one explains`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(oauthServer(false))))
        t.sent.clear()

        vm.onOAuthResult(McpOAuthRelay.Result(true, "m9", null))
        assertTrue(vm.state.value.mcpNotice!!.startsWith("Signed in to notion"))
        assertNotNull(t.last("mcp.list"))
        assertEquals("m9", t.last("mcp.probe")!!.payload.getString("serverId"))

        vm.onOAuthResult(McpOAuthRelay.Result(false, null, "MCP_OAUTH_STATE_MISMATCH"))
        assertEquals("That sign-in expired. Start it again.", vm.state.value.mcpError)
    }

    @Test
    fun `sign out deletes the stored sign-in and reloads`() {
        val (vm, t) = connected()
        vm.handleFrame("mcp.servers", JSONObject().put("servers", JSONArray().put(oauthServer(true))))
        assertTrue(vm.state.value.server("m9")!!.signedIn)
        vm.signOut("m9")
        assertEquals("m9", t.last("mcp.oauth.signout")!!.payload.getString("serverId"))
        t.sent.clear()
        vm.handleFrame("mcp.oauth.signed_out", JSONObject().put("ok", true).put("serverId", "m9"))
        assertNotNull(t.last("mcp.list"))
        assertFalse("m9" in vm.state.value.mcpBusy)
    }

    @Test
    fun `a browser sign-in server saves without a test and starts the sign-in`() {
        val (vm, t) = connected()
        vm.startServerAdd()
        vm.saveServer(McpDraft(url = "https://mcp.notion.com/mcp", name = "Notion", auth = "oauth"), "")
        val upsert = t.last("mcp.upsert")!!.payload
        assertEquals("oauth", upsert.getString("auth"))
        assertNull(t.last("mcp.test"))
        vm.handleFrame("mcp.server_upserted", JSONObject().put("ok", true).put("serverId", "m9"))
        assertEquals("m9", t.last("mcp.oauth.start")!!.payload.getString("serverId"))
        assertNull(t.last("mcp.token"))
    }

    @Test
    fun `the redirect is carried to the runtime once and the outcome kept for the screen`() {
        McpOAuthRelay.consume()
        val t = FakeTransport()
        var timeout: (() -> Unit)? = null
        val redirect = "pocketagents://mcp/oauth/callback?code=fixture-code&state=fixture-state"
        McpOAuthRelay.deliver(t, redirect) { _, task -> timeout = task }
        assertEquals(redirect, t.last("mcp.oauth.callback")!!.payload.getString("url"))
        assertNull(McpOAuthRelay.result.value)

        t.emit("mcp.oauth.completed", JSONObject().put("ok", true).put("serverId", "m9"))
        assertEquals(McpOAuthRelay.Result(true, "m9", null), McpOAuthRelay.result.value)
        assertFalse(t.connected)
        timeout!!.invoke()
        assertEquals("a late timeout does not replace the outcome", McpOAuthRelay.Result(true, "m9", null), McpOAuthRelay.result.value)
        McpOAuthRelay.consume()

        // No runtime: the sign-in is reported as not finished rather than left hanging.
        val asleep = FakeTransport().apply { autoReady = false }
        McpOAuthRelay.deliver(asleep, redirect) { _, task -> timeout = task }
        assertNull(asleep.last("mcp.oauth.callback"))
        timeout!!.invoke()
        assertEquals(McpOAuthRelay.Result(false, null, McpOAuthRelay.UNREACHABLE), McpOAuthRelay.result.value)
        McpOAuthRelay.consume()
    }

    // ------------------------------------------------------------ link rules

    @Test
    fun `mcp links map to what the runtime supports`() {
        val r = checkMcpLink("https://mcp.deepwiki.com/mcp") as McpLinkCheck.Remote
        assertEquals("deepwiki", r.suggestedName)
        assertEquals("auto", r.transport)
        assertEquals("sse", (checkMcpLink("https://x.example.com/sse") as McpLinkCheck.Remote).transport)
        val sm = checkMcpLink("smithery.ai/server/@acme/notes-mcp") as McpLinkCheck.Remote
        assertEquals("https://server.smithery.ai/@acme/notes-mcp/mcp", sm.url)
        assertEquals("token", sm.auth)
        assertTrue(checkMcpLink("https://github.com/o/r") is McpLinkCheck.Error)
        assertTrue(checkMcpLink("http://x.test") is McpLinkCheck.Error)
        assertTrue(checkMcpLink("") is McpLinkCheck.Error)
    }

    @Test
    fun `skill error codes read as sentences`() {
        assertEquals("Not found. Check the owner, repo and path.", skillErrorMessage("SKILL_FETCH_HTTP: HTTP 404 for repo o/r"))
        assertEquals("That branch, tag or repo wasn't found.", skillErrorMessage("SKILL_REF_NOT_FOUND: HTTP 422 for ref x"))
        assertEquals("Something went wrong.", skillErrorMessage(null))
        assertEquals("Installed 2 skills", CapabilitiesReducer.installedNotice(2, 0))
    }
}
