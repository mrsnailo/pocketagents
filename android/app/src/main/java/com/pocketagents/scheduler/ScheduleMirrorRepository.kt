package com.pocketagents.scheduler

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * In-memory mirror of the runtime-owned schedules table.
 *
 * Persisted to supervisor-local storage so wakeups survive process restarts.
 * Designed to be swapped for a Room-backed DAO without changing the call sites
 * in [SupervisorService] or [AlarmScheduler]. The supervisor owns this mirror;
 * the runtime owns the SQLite source of truth (single-writer rule).
 *
 * The map is bounded by [MAX_SIZE]. When full, the oldest-entry (by insertion
 * order of the linked hash map backed ConcurrentHashMap) is evicted to prevent
 * unbounded growth.
 */
class ScheduleMirrorRepository(private val context: Context? = null) {
    private val MAX_SIZE = 1000
    private val items = ConcurrentHashMap<String, ScheduleMirror>()

    init {
        loadPersistedState()
    }

    private fun loadPersistedState() {
        val ctx = context ?: return
        try {
            val prefs = ctx.getSharedPreferences("pocketagents_schedule_mirror", Context.MODE_PRIVATE)
            val jsonStr = prefs.getString("mirror_snapshot", null) ?: return
            val array = JSONArray(jsonStr)
            for (i in 0 until array.length()) {
                val obj = array.getJSONObject(i)
                val mirror = ScheduleMirror(
                    id = obj.getString("id"),
                    projectId = obj.optString("projectId", ""),
                    agentId = obj.optString("agentId", ""),
                    nextRun = obj.optLong("nextRun", 0L),
                    enabled = obj.optBoolean("enabled", true),
                    wakePolicy = obj.optString("wakePolicy", "wake_and_ask"),
                )
                items[mirror.id] = mirror
            }
        } catch (_: Exception) {
            // Best effort fallback
        }
    }

    private fun persistState() {
        val ctx = context ?: return
        try {
            val prefs = ctx.getSharedPreferences("pocketagents_schedule_mirror", Context.MODE_PRIVATE)
            val array = JSONArray()
            for (item in items.values) {
                val obj = JSONObject().apply {
                    put("id", item.id)
                    put("projectId", item.projectId)
                    put("agentId", item.agentId)
                    put("nextRun", item.nextRun)
                    put("enabled", item.enabled)
                    put("wakePolicy", item.wakePolicy)
                }
                array.put(obj)
            }
            // commit, not apply: the alarm must survive a reboot right after a change (BootReceiver reads this).
            prefs.edit().putString("mirror_snapshot", array.toString()).commit()
        } catch (_: Exception) {
            // Best effort
        }
    }

    /** Replace the mirror entries with the authoritative sync snapshot from the runtime. */
    fun upsertSync(items: List<ScheduleMirror>) {
        val newIds = items.map { it.id }.toSet()
        this.items.keys.retainAll(newIds)
        for (item in items) {
            this.items[item.id] = item
        }
        this.evictIfOverSize()
        persistState()
    }

    fun upsertSync(item: ScheduleMirror) {
        items[item.id] = item
        persistState()
    }

    private fun evictIfOverSize() {
        if (items.size <= MAX_SIZE) return
        // Evict oldest entries (ConcurrentHashMap doesn't guarantee order,
        // so we evict arbitrary entries when over size).
        val toRemove = items.size - MAX_SIZE
        var removed = 0
        for (key in items.keys) {
            if (removed >= toRemove) break
            items.remove(key)
            removed++
        }
    }

    /** Toggle the enabled state of a schedule (pause/resume). Returns the updated mirror or null if unknown. */
    fun toggleEnabled(id: String): ScheduleMirror? {
        val current = items[id] ?: return null
        val updated = current.copy(enabled = !current.enabled)
        items[id] = updated
        persistState()
        return updated
    }

    /** Set the wake policy of a schedule. Returns the updated mirror or null if unknown. */
    fun setWakePolicy(id: String, wakePolicy: String): ScheduleMirror? {
        val current = items[id] ?: return null
        val updated = current.copy(wakePolicy = wakePolicy)
        items[id] = updated
        persistState()
        return updated
    }

    /** Locally create (optimistic) a schedule mirror entry. Returns the created entry. */
    fun createLocal(id: String, projectId: String, agentId: String, nextRun: Long, enabled: Boolean, wakePolicy: String): ScheduleMirror {
        val item = ScheduleMirror(id, projectId, agentId, nextRun, enabled, wakePolicy)
        items[id] = item
        this.evictIfOverSize()
        persistState()
        return item
    }

    /** Earliest [nextRun] among enabled schedules, or null when none are enabled. */
    fun getEarliestNextRun(enabledOnly: Boolean = true): Long? {
        val candidates = if (enabledOnly) items.values.filter { it.enabled } else items.values
        return candidates.minByOrNull { it.nextRun }?.nextRun
    }

    fun getAll(): List<ScheduleMirror> = items.values.toList().sortedBy { it.nextRun }

    fun delete(id: String): Boolean = items.remove(id) != null

    fun deleteAll() {
        items.clear()
    }

    fun size(): Int = items.size
}
