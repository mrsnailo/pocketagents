package com.pocketagents.ui

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ModelCatalogTest {
    private val payload = JSONObject("""
        {"providers":[
          {"id":"gemini","name":"Gemini","keyless":false,"hasKey":true,"models":[{"id":"gemini-2.5-flash","name":"Gemini 2.5 Flash","free":false}]},
          {"id":"groq","name":"Groq","keyless":false,"hasKey":false,"models":[{"id":"llama","name":"Llama","free":true}]},
          {"id":"opencode","name":"OpenCode Zen","keyless":true,"hasKey":false,"models":[{"id":"big-pickle","name":"Big Pickle","free":true}]},
          {"id":"kilo","name":"Kilo","keyless":true,"hasKey":false,"models":[{"id":"nvidia/nemotron-3-nano-30b-a3b:free","name":"Nemotron 3 Nano","free":true},{"id":"x-ai/grok","name":"Grok","free":false}],"error":null},
          {"id":"broken","keyless":true,"models":[],"error":"timeout"}
        ]}
    """.trimIndent())

    @Test
    fun `keyless providers come first, then keyed providers with a key, unusable ones are hidden`() {
        val sections = ModelCatalog.sections(ModelCatalog.parse(payload), "")
        assertEquals(listOf("opencode", "kilo", "broken", "gemini"), sections.map { it.id })
        assertEquals("broken", sections[2].name)
        assertEquals("timeout", sections[2].error)
        assertNull(sections[1].error)
        assertTrue(sections[1].models.first().free)
    }

    @Test
    fun `keyless providers without a key list only free models, with a key all of them`() {
        val kilo = ModelCatalog.sections(ModelCatalog.parse(payload), "").single { it.id == "kilo" }
        assertEquals(listOf("nvidia/nemotron-3-nano-30b-a3b:free"), kilo.models.map { it.id })
        val keyed = ModelCatalog.parse(payload).map { if (it.id == "kilo") it.copy(hasKey = true) else it }
        assertEquals(2, ModelCatalog.sections(keyed, "").single { it.id == "kilo" }.models.size)
        assertTrue(ModelCatalog.sections(ModelCatalog.parse(payload), "grok").isEmpty())
    }

    @Test
    fun `search filters models by id or name and hides empty providers`() {
        val providers = ModelCatalog.parse(payload)
        val nano = ModelCatalog.sections(providers, "NANO")
        assertEquals(listOf("kilo"), nano.map { it.id })
        assertEquals(1, nano.single().models.size)
        val byProvider = ModelCatalog.sections(providers, "gemini")
        assertEquals(listOf("gemini"), byProvider.map { it.id })
        assertTrue(ModelCatalog.sections(providers, "zzz").isEmpty())
        assertTrue(ModelCatalog.sections(providers, "llama").isEmpty())
    }

    @Test
    fun `pinned model round-trips through config and shortens long ids`() {
        val pinned = PinnedModel("kilo", "nvidia/nemotron-3-nano-30b-a3b:free")
        val config = JSONObject().put("modelGroup", "@fast").put("model", pinned.toJson())
        assertEquals(pinned, PinnedModel.fromConfig(config))
        assertEquals("kilo · nvidia/nemotron-3-nano-30b-…", pinned.label)
        assertEquals("opencode · big-pickle", PinnedModel("opencode", "big-pickle").label)
        assertNull(PinnedModel.fromConfig(JSONObject().put("model", JSONObject.NULL)))
        assertNull(PinnedModel.fromConfig(JSONObject().put("model", JSONObject().put("provider", "kilo"))))
    }
}

class BuiltInToolsTest {
    private val servers = BuiltInTools.parseServers(JSONObject("""
        {"servers":[
          {"id":"uuid-web","name":"web-search","enabled":true,"allowedTools":[]},
          {"id":"uuid-browser","name":"browser","enabled":true,"allowedTools":["browser_extra"]},
          {"id":"uuid-git","name":"git","enabled":false},
          {"id":"uuid-gh","name":"github","enabled":true},
          {"id":"uuid-mem","name":"memory","enabled":true}
        ]}
    """.trimIndent()))

    @Test
    fun `rows map bundled servers by name with attach and global state`() {
        val rows = BuiltInTools.rows(servers, setOf("uuid-browser", "uuid-gh"))
        assertEquals(listOf("Web search", "Browser", "Git", "Memory", "Calendar", "Mail", "Self-setup"), rows.map { it.spec.label })
        // R6: Self-setup is listed like the others and is off until the owner switches it on.
        assertFalse(rows[6].attached)
        // Calendar and mail servers are not in this list: their switches stay off.
        assertNull(rows[4].serverId)
        assertFalse(rows[5].switchEnabled)
        val (web, browser, git) = rows
        assertFalse(rows[3].attached)
        assertEquals("Saves and searches notes in this project", rows[3].supporting)
        assertFalse(web.attached)
        assertTrue(web.switchEnabled)
        assertTrue(browser.attached)
        assertEquals("Reads and acts on pages; asks before each task", browser.supporting)
        assertFalse(git.switchEnabled)
        assertEquals("OFF IN SETTINGS", git.supporting)
        assertEquals("Browser", BuiltInTools.summary(rows))
    }

    @Test
    fun `globally disabled but attached server can still be turned off`() {
        val git = BuiltInTools.rows(servers, setOf("uuid-git"))[2]
        assertTrue(git.attached)
        assertTrue(git.switchEnabled)
    }

    @Test
    fun `missing server disables the switch and summary is alphabetical`() {
        val rows = BuiltInTools.rows(servers.filter { it.name != "web-search" }, emptySet())
        assertNull(rows[0].serverId)
        assertFalse(rows[0].switchEnabled)
        assertEquals("None yet", BuiltInTools.summary(rows))
        val both = BuiltInTools.rows(servers, setOf("uuid-web", "uuid-browser"))
        assertEquals("Browser, Web search", BuiltInTools.summary(both))
    }

    @Test
    fun `attach grants every tool of the server including write tools`() {
        val browserTools = BuiltInTools.toolsToGrant("uuid-browser", servers)
        assertEquals(11, browserTools.size)
        assertTrue(browserTools.containsAll(listOf("browser_act", "browser_navigate", "browser_request_takeover", "browser_tab", "browser_find", "browser_extra")))
        val gitTools = BuiltInTools.toolsToGrant("uuid-git", servers)
        assertEquals(22, gitTools.size)
        assertTrue(gitTools.containsAll(listOf("git_status", "git_add", "git_commit", "git_push", "git_merge_session", "github_pr_create",
            "git_remote_list", "git_remote_set", "github_repo_list", "git_list_files")))
        assertEquals(listOf("memory_save", "memory_search"), BuiltInTools.toolsToGrant("uuid-mem", servers))
        assertTrue(BuiltInTools.toolsToGrant("unknown", servers).isEmpty())
    }
}
