package com.pocketagents.ui.backup

import android.content.Context
import android.content.SharedPreferences
import com.pocketagents.ui.theme.ThemePrefs
import com.pocketagents.ui.theme.ThemePrefsStore
import org.json.JSONArray
import org.json.JSONObject

/**
 * Android-side preferences in a workspace backup (`data/app-prefs.json`): theme and accent,
 * chat and memory preferences, and writing-assist preferences without the per-app history
 * ("seen apps"). The runtime stores this object as-is; this side decides what it may contain,
 * so a backup from someone else can only set these known values.
 */
object BackupAppPrefs {
    private const val MAX_TEXT = 16_000

    /** Plain map of SharedPreferences values, so the logic is testable without a Context. */
    data class Snapshot(
        val themeJson: String?,
        val chatJson: String?,
        val pinnedNotes: Set<String>,
        val assist: Map<String, Any?>,
    )

    fun toJson(s: Snapshot): JSONObject {
        val out = JSONObject()
        s.themeJson?.takeIf { it.length <= MAX_TEXT }?.let { out.put("theme", JSONObject().put("json", it)) }
        s.chatJson?.takeIf { it.length <= MAX_TEXT }?.let { out.put("chat", JSONObject().put("json", it)) }
        if (s.pinnedNotes.isNotEmpty()) out.put("memory", JSONObject().put("pinned", JSONArray(s.pinnedNotes.sorted().take(500))))
        if (s.assist.isNotEmpty()) {
            val a = JSONObject()
            for ((k, v) in s.assist) when (v) {
                is Boolean, is String -> a.put(k, v)
                is Collection<*> -> a.put(k, JSONArray(v.filterIsInstance<String>().sorted().take(500)))
            }
            out.put("writingAssist", a)
        }
        return out
    }

    /** Validates an imported object; unknown names and wrong types are dropped, never applied. */
    fun fromJson(o: JSONObject): Snapshot {
        val theme = o.optJSONObject("theme")?.opt("json") as? String
        val themeJson = theme?.takeIf { it.length <= MAX_TEXT }?.let { ThemePrefs.fromJson(it) }?.let { com.google.gson.Gson().toJson(it.sanitized()) }
        val chat = (o.optJSONObject("chat")?.opt("json") as? String)?.takeIf { it.length <= MAX_TEXT && runCatching { JSONObject(it) }.isSuccess }
        val pinned = o.optJSONObject("memory")?.optJSONArray("pinned").strings().filter { it.length in 1..128 }.toSet()
        val a = o.optJSONObject("writingAssist") ?: JSONObject()
        val assist = buildMap<String, Any?> {
            for (k in listOf("enabled", "menu", "bubble")) (a.opt(k) as? Boolean)?.let { put(k, it) }
            for (k in listOf("model_label", "last_action", "last_tone")) (a.opt(k) as? String)?.takeIf { it.length <= 200 }?.let { put(k, it) }
            a.optJSONArray("hidden_packages")?.let { arr -> put("hidden_packages", arr.strings().filter { it.length in 1..255 && Regex("[A-Za-z0-9_.]+").matches(it) }.toSet()) }
        }
        return Snapshot(themeJson, chat, pinned, assist)
    }

    /** Whether the backup had writing assist on (the new phone needs the Accessibility grant again). */
    fun writingAssistOn(s: Snapshot): Boolean = s.assist["enabled"] == true

    // ---------------------------------------------------------------- Android I/O

    private fun theme(c: Context) = c.getSharedPreferences("pa_theme", Context.MODE_PRIVATE)
    private fun chat(c: Context) = c.getSharedPreferences("ChatPrefs", Context.MODE_PRIVATE)
    private fun memory(c: Context) = c.getSharedPreferences("MemoryPrefs", Context.MODE_PRIVATE)
    private fun assist(c: Context) = c.getSharedPreferences(com.pocketagents.assist.WritingAssistPrefs.FILE, Context.MODE_PRIVATE)

    fun read(c: Context): Snapshot {
        val a = assist(c)
        val assistMap = buildMap<String, Any?> {
            for (k in listOf("enabled", "menu", "bubble")) if (a.contains(k)) put(k, a.getBoolean(k, false))
            for (k in listOf("model_label", "last_action", "last_tone")) a.getString(k, null)?.let { put(k, it) }
            a.getStringSet("hidden_packages", null)?.let { put("hidden_packages", it.toSet()) }
        }
        return Snapshot(
            themeJson = theme(c).getString(ThemePrefsStore.KEY, null),
            chatJson = chat(c).getString("chat_prefs_v2", null),
            pinnedNotes = memory(c).getStringSet("pinned_note_ids", emptySet()).orEmpty().toSet(),
            assist = assistMap,
        )
    }

    /** Writes validated values; anything the backup did not carry is left as it is. */
    fun apply(c: Context, s: Snapshot) {
        s.themeJson?.let { theme(c).edit().putString(ThemePrefsStore.KEY, it).apply() }
        s.chatJson?.let { chat(c).edit().putString("chat_prefs_v2", it).apply() }
        if (s.pinnedNotes.isNotEmpty()) memory(c).edit().putStringSet("pinned_note_ids", s.pinnedNotes).apply()
        if (s.assist.isNotEmpty()) {
            val e: SharedPreferences.Editor = assist(c).edit()
            for ((k, v) in s.assist) when (v) {
                is Boolean -> e.putBoolean(k, v)
                is String -> e.putString(k, v)
                is Set<*> -> e.putStringSet(k, v.filterIsInstance<String>().toSet())
            }
            e.apply()
            runCatching { com.pocketagents.assist.WritingAssistPrefs(c).syncMenuComponent() }
        }
    }
}
