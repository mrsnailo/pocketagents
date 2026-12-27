package com.pocketagents.ui

import android.content.Context
import android.content.SharedPreferences
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken

/**
 * Persists per-project chat preferences (last selected agent + session).
 * Uses SharedPreferences with a simple JSON map keyed by projectId.
 * Unit-testable on plain JVM (no-op when context is null).
 */
class ChatPrefs private constructor(private val prefs: SharedPreferences?) {
    private val gson = Gson()
    private val KEY = "chat_prefs_v2"
    private var transientMap = mutableMapOf<String, ProjectChatPrefs>()

    private fun getMap(): MutableMap<String, ProjectChatPrefs> {
        if (prefs == null) return transientMap.toMutableMap()
        val json = prefs.getString(KEY, "{}") ?: "{}"
        return try {
            gson.fromJson(json, object : TypeToken<MutableMap<String, ProjectChatPrefs>>() {}.type) ?: mutableMapOf()
        } catch (_: Exception) {
            mutableMapOf()
        }
    }

    private fun putMap(map: Map<String, ProjectChatPrefs>) {
        transientMap = map.toMutableMap()
        prefs?.edit()?.putString(KEY, gson.toJson(map))?.apply()
    }

    /** True once the owner sent a message from this phone (first run shows only before that). */
    fun hasSentOnce(): Boolean = prefs?.getBoolean(SENT_KEY, false) ?: transientSent

    fun markSent() {
        transientSent = true
        prefs?.edit()?.putBoolean(SENT_KEY, true)?.apply()
    }
    private var transientSent = false
    private val SENT_KEY = "sent_once"

    /** Get the last selected agent ID for a project. */
    fun getLastAgent(projectId: String): String? = getMap()[projectId]?.lastAgentId

    /** Get the last selected session ID for a project. */
    fun getLastSession(projectId: String, agentId: String? = null): String? {
        val value = getMap()[projectId] ?: return null
        return if (agentId == null) value.lastSessionId else value.agentSessions[agentId]
    }

    /** Save the last selected agent ID for a project. */
    fun setLastAgent(projectId: String, agentId: String) {
        val map = getMap().toMutableMap()
        val current = map[projectId] ?: ProjectChatPrefs()
        map[projectId] = current.copy(lastAgentId = agentId)
        putMap(map)
    }

    /** Save the last selected session ID for a project. */
    fun setLastSession(projectId: String, sessionId: String, agentId: String? = null) {
        val map = getMap().toMutableMap()
        val current = map[projectId] ?: ProjectChatPrefs()
        map[projectId] = current.copy(lastSessionId = sessionId, agentSessions = current.agentSessions.toMutableMap().apply {
            if (agentId != null) put(agentId, sessionId)
        })
        putMap(map)
    }

    /** Get starred agent IDs for a project (pinned row on Home). */
    fun getStarredAgents(projectId: String): Set<String> = getMap()[projectId]?.starredAgents ?: setOf()

    /** Toggle starred state for an agent in a project. */
    fun toggleStarredAgent(projectId: String, agentId: String) {
        val map = getMap().toMutableMap()
        val current = map[projectId] ?: ProjectChatPrefs()
        val starred = current.starredAgents.toMutableSet()
        if (starred.contains(agentId)) {
            starred.remove(agentId)
        } else if (starred.size < 4) {
            starred.add(agentId)
        }
        map[projectId] = current.copy(starredAgents = starred, starsInitialized = true)
        putMap(map)
    }

    /** Initialize default starred agents (first 3 agents) if none set. */
    fun initializeStarredAgents(projectId: String, agentIds: List<String>) {
        val map = getMap().toMutableMap()
        val current = map[projectId] ?: ProjectChatPrefs()
        if (!current.starsInitialized && current.starredAgents.isEmpty() && agentIds.isNotEmpty()) {
            map[projectId] = current.copy(starredAgents = agentIds.take(3).toSet(), starsInitialized = true)
            putMap(map)
        }
    }

    companion object {
        /** Create ChatPrefs from a Context (or null for tests). */
        fun create(context: Context?): ChatPrefs {
            return ChatPrefs(context?.getSharedPreferences("ChatPrefs", Context.MODE_PRIVATE))
        }

        /** Test-only constructor with a pre-configured SharedPreferences. */
        fun createForTest(prefs: SharedPreferences?): ChatPrefs {
            return ChatPrefs(prefs)
        }
    }
}

/** Per-project chat preferences. */
data class ProjectChatPrefs(
    val lastAgentId: String? = null,
    val lastSessionId: String? = null,
    val starredAgents: Set<String> = emptySet(),
    val starsInitialized: Boolean = false,
    val agentSessions: Map<String, String> = emptyMap(),
)