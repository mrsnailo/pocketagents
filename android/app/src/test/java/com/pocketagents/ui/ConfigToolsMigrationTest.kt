package com.pocketagents.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONArray
import org.json.JSONObject

class ConfigToolsMigrationTest {

    @Test
    fun `migrates legacy tool toggles into config tools`() {
        val config = """{"name":"a","web_search":true,"shell_exec":false}"""
        val (migrated, changed) = migrateConfigTools(config)
        assertTrue(changed)
        val obj = JSONObject(migrated)
        assertFalse(obj.has("web_search"))
        assertFalse(obj.has("shell_exec"))
        val tools = obj.getJSONArray("tools")
        assertEquals(2, tools.length())
        val web = tools.getJSONObject(0)
        assertEquals("web_search", web.getString("id"))
        assertTrue(web.getBoolean("enabled"))
        val shell = tools.getJSONObject(1)
        assertEquals("shell_exec", shell.getString("id"))
        assertFalse(shell.getBoolean("enabled"))
    }

    @Test
    fun `no legacy keys means no change`() {
        val config = """{"name":"a","modelGroup":"@fast"}"""
        val (migrated, changed) = migrateConfigTools(config)
        assertFalse(changed)
        assertEquals(JSONObject(config).toString(), migrated)
    }

    @Test
    fun `already migrated is a no-op`() {
        val config = """{"name":"a","tools":[{"id":"web_search","enabled":true}]}"""
        val (migrated, changed) = migrateConfigTools(config)
        assertFalse(changed)
        assertEquals(config, migrated)
    }

    @Test
    fun `empty config is a no-op`() {
        val (migrated, changed) = migrateConfigTools("{}")
        assertFalse(changed)
        assertEquals("{}", migrated)
    }

    @Test
    fun `only some legacy keys are migrated`() {
        val config = """{"web_search":true,"device_health":false}"""
        val (migrated, changed) = migrateConfigTools(config)
        assertTrue(changed)
        val obj = JSONObject(migrated)
        val tools = obj.getJSONArray("tools")
        assertEquals(2, tools.length())
        assertFalse(obj.has("web_search"))
        assertFalse(obj.has("device_health"))
        val ids = (0 until tools.length()).map { tools.getJSONObject(it).getString("id") }.toSortedSet()
        assertEquals(setOf("device_health", "web_search"), ids)
    }

    @Test
    fun `null legacy key is skipped`() {
        val config = """{"web_search":null,"shell_exec":true}"""
        val (migrated, changed) = migrateConfigTools(config)
        assertTrue(changed)
        val obj = JSONObject(migrated)
        assertTrue(obj.has("web_search")) // null keys are left in place
        val tools = obj.getJSONArray("tools")
        assertEquals(1, tools.length())
        assertEquals("shell_exec", tools.getJSONObject(0).getString("id"))
    }

    @Test
    fun `running twice is idempotent`() {
        val config = """{"web_search":true}"""
        val (first, changed1) = migrateConfigTools(config)
        assertTrue(changed1)
        val (second, changed2) = migrateConfigTools(first)
        assertFalse(changed2)
        assertEquals(first, second)
    }
}
