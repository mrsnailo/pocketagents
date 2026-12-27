package com.pocketagents.ui.nav

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import java.net.URI
import java.net.URLDecoder

/**
 * Where a notification asked the app to go (R4): `pocketagents://chat?project=…&agent=…&session=…`
 * ("Agent replied"), `pocketagents://asks?approval=…` (an approval) or `pocketagents://schedules`.
 * MainActivity offers the target; the app shell takes it once and navigates.
 */
object NotificationDeepLink {
    sealed class Target {
        data class Chat(val projectId: String, val agentId: String, val sessionId: String) : Target()
        data class Asks(val approvalId: String?) : Target()
        object Schedules : Target()
        /** Quick-task widget: a new chat with the agent used last. */
        object NewTask : Target()
    }

    @Volatile private var pending: Target? = null
    /** Bumped on every offer so a composable can react. */
    var version by mutableIntStateOf(0)
        private set

    fun offer(target: Target) {
        pending = target
        version++
    }

    fun take(): Target? = pending.also { pending = null }

    /** Null for anything that is not one of the links above. */
    fun parse(link: String?): Target? {
        if (link == null) return null
        val uri = try { URI(link) } catch (_: Exception) { return null }
        if (uri.scheme != "pocketagents") return null
        val query = (uri.rawQuery ?: "").split('&').mapNotNull { part ->
            val eq = part.indexOf('=')
            if (eq <= 0) null else part.substring(0, eq) to URLDecoder.decode(part.substring(eq + 1), "UTF-8")
        }.toMap()
        return when (uri.host) {
            "chat" -> {
                val project = query["project"].orEmpty()
                val agent = query["agent"]?.takeIf { it.isNotBlank() } ?: return null
                val session = query["session"]?.takeIf { it.isNotBlank() } ?: return null
                Target.Chat(project, agent, session)
            }
            "asks" -> Target.Asks(query["approval"]?.takeIf { it.isNotBlank() })
            "schedules" -> Target.Schedules
            "task" -> Target.NewTask
            else -> null
        }
    }
}
