package com.pocketagents.ui

import org.json.JSONArray
import org.json.JSONObject

/**
 * Legacy per-agent tool toggle keys that used to live directly on agent config
 * (web.search, shell.exec, ...). These are really built-in tools, not skills.
 * R8b migrates them once into `config.tools[]`.
 */
val LEGACY_TOOL_KEYS = setOf("web_search", "shell_exec", "device_health", "memory_search", "cli_agent")

/**
 * Moves legacy per-agent tool toggles out of flat config fields into a
 * `config.tools[]` array. Idempotent: if `config.tools[]` already exists it is
 * a no-op, so running twice changes nothing.
 *
 * Pure Kotlin — no Android framework, JVM-testable.
 *
 * @return the migrated configJson and whether any change was made.
 */
fun migrateConfigTools(configJson: String): Pair<String, Boolean> {
    val obj = JSONObject(configJson)
    if (obj.has("tools")) return configJson to false // already migrated

    val tools = JSONArray()
    var changed = false
    for (key in LEGACY_TOOL_KEYS) {
        if (obj.has(key) && !obj.isNull(key)) {
            tools.put(JSONObject().put("id", key).put("enabled", obj.optBoolean(key, false)))
            obj.remove(key)
            changed = true
        }
    }
    if (changed) obj.put("tools", tools)
    return obj.toString() to changed
}
