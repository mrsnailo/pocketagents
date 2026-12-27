package com.pocketagents.approvals

import com.pocketagents.ui.settings.capabilities.parseAgentChanges
import com.pocketagents.ui.settings.capabilities.skillSourceLabel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SetupAskCopyTest {
    @Test
    fun `skill create shows the whole text behind a toggle and no raw kind label`() {
        val p = JSONObject().put("name", "weekly-report").put("content", "---\nname: weekly-report\n---\nBody").put("lineCount", 3)
            .put("untrusted", JSONArray())
        val text = AskCopy.describe("setup_skill_create", "skill_create", "Lead Gen wants to create the skill weekly-report", p, "Lead Gen")
        assertEquals("Lead Gen wants to create the skill weekly-report", text.title)
        assertEquals("---\nname: weekly-report\n---\nBody", text.preview)
        assertEquals("Read the whole skill (3 lines)", text.previewLabel)
        assertTrue(text.warnings.isEmpty())
        assertNull(AskCopy.kindLabel("setup_skill_create", "skill_create"))
        assertTrue(AskCopy.isSetupAsk("setup_skill_create"))
    }

    @Test
    fun `untrusted content in the chat is named on the ask`() {
        val p = JSONObject().put("name", "x").put("untrusted", JSONArray().put("browser").put("mcp:Notion"))
        val text = AskCopy.describe("setup_skill_create", "skill_create", "", p, "Scout")
        assertEquals(listOf("This chat read a web page and output from Notion. This request may come from that content, not from you."), text.warnings)
    }

    @Test
    fun `skill update shows the diff and a change count`() {
        val p = JSONObject().put("name", "x").put("added", 1).put("removed", 1)
            .put("diff", JSONArray().put("- old").put("+ new").put("  same"))
        val text = AskCopy.describe("setup_skill_update", "skill_update", "", p, "Scout")
        assertEquals(listOf("- old", "+ new", "  same"), text.diff)
        assertEquals("+1 −1", text.chip)
    }

    @Test
    fun `mcp add puts the host first and always warns about third-party code`() {
        val p = JSONObject().put("name", "Crunchbase").put("host", "mcp.crunchbase.com").put("url", "https://mcp.crunchbase.com/mcp")
        val text = AskCopy.describe("setup_mcp_add", "mcp_add", "", p, "Scout")
        assertEquals("mcp.crunchbase.com", text.host)
        assertTrue(text.warnings.single().startsWith("Third-party code"))
    }

    @Test
    fun `tool request lists each tool to tick`() {
        val p = JSONObject().put("requested", JSONArray()
            .put(JSONObject().put("id", "calendar").put("label", "Calendar").put("detail", "Reads events"))
            .put(JSONObject().put("id", "mail").put("label", "Mail")))
        val text = AskCopy.describe("setup_tools", "agent_request_tools", "", p, "Lead Gen")
        assertEquals(listOf("calendar", "mail"), text.choices.map { it.id })
        assertEquals("Reads events", text.choices[0].detail)
    }

    @Test
    fun `notification for a setup ask names the warning`() {
        val p = JSONObject().put("name", "x").put("untrusted", JSONArray().put("web"))
        val (title, body) = AskCopy.notification("setup_skill_create", "skill_create", "Scout wants to create the skill x", p, "Scout")
        assertEquals("Scout wants to create the skill x?", title)
        assertTrue(body.startsWith("This chat read web search results"))
    }

    @Test
    fun `skills an agent wrote are labelled with their maker`() {
        assertEquals("Made by Research Scout", skillSourceLabel("agent:agent-research", "Research Scout"))
        assertEquals("Made by an agent", skillSourceLabel("agent:gone"))
        assertEquals("Pasted", skillSourceLabel("paste"))
    }

    @Test
    fun `changes made by agents parse with undo state`() {
        val arr = JSONArray()
            .put(JSONObject().put("id", "c1").put("agentName", "Scout").put("kind", "skill_create").put("title", "Created skill x").put("createdAt", 5L).put("undoneAt", JSONObject.NULL))
            .put(JSONObject().put("id", "c2").put("agentName", JSONObject.NULL).put("kind", "mcp_add").put("title", "Added server").put("createdAt", 4L).put("undoneAt", 9L))
        val parsed = parseAgentChanges(arr)
        assertNull(parsed[0].undoneAt)
        assertEquals(9L, parsed[1].undoneAt)
        assertEquals("A deleted agent", parsed[1].agentName)
    }

    @Test
    fun `an added server that needs sign-in is marked on its change`() {
        val arr = JSONArray().put(JSONObject().put("id", "c1").put("agentName", "Scout").put("kind", "mcp_add").put("title", "Added MCP server X")
            .put("createdAt", 1L).put("targetId", "srv-1").put("detail", JSONObject().put("signInNeeded", true)))
        val c = parseAgentChanges(arr).single()
        assertEquals("srv-1", c.targetId)
        assertTrue(c.signInNeeded)
    }
}
