package com.pocketagents.ui.nav

import android.os.Bundle
import androidx.annotation.Keep
import kotlinx.serialization.json.Json
import com.pocketagents.ui.usage.UsageSegment

enum class NavTab { Agents, Asks, Memory, Settings }

sealed class NavDestination {
    object Agents : NavDestination()
    object Asks : NavDestination()
    object Memory : NavDestination()
    object Settings : NavDestination()
    data class Node(val from: NavTab = NavTab.Agents) : NavDestination()
    data class Chat(val agentId: String, val from: NavTab = NavTab.Agents) : NavDestination()
    data class AgentSettings(val agentId: String, val from: NavTab = NavTab.Settings) : NavDestination()
    data class CreateAgent(val from: NavTab = NavTab.Agents) : NavDestination()
    data class Usage(
        val from: NavTab = NavTab.Agents,
        val segment: UsageSegment = UsageSegment.WEEK,
        val agentFilter: String? = null,
    ) : NavDestination()
    data class Jobs(val from: NavTab = NavTab.Agents) : NavDestination()
    data class Projects(val from: NavTab = NavTab.Agents) : NavDestination()
    data class Project(val projectId: String, val from: NavTab = NavTab.Agents) : NavDestination()
    /** What one chat changed on its branch (pushed from the chat menu or a branch card). */
    data class Changes(val projectId: String, val sessionId: String, val from: NavTab = NavTab.Agents) : NavDestination()
    data class Browser(val taskId: String, val from: NavTab = NavTab.Agents) : NavDestination()
    /** Another app shared text or files into PocketAgents: pick the agent that gets them. */
    data class Share(val from: NavTab = NavTab.Agents) : NavDestination()

    companion object {
        fun isTab(d: NavDestination): Boolean = d is Agents || d is Asks || d is Memory || d is Settings
        fun isPushed(d: NavDestination): Boolean = !isTab(d)

        fun toDestination(tab: NavTab): NavDestination = when (tab) {
            NavTab.Agents -> Agents
            NavTab.Asks -> Asks
            NavTab.Memory -> Memory
            NavTab.Settings -> Settings
        }

        fun selectedTabOf(dest: NavDestination): NavTab = when (dest) {
            is Agents -> NavTab.Agents
            is Asks -> NavTab.Asks
            is Memory -> NavTab.Memory
            is Settings -> NavTab.Settings
            is Node -> dest.from
            is Chat -> dest.from
            is AgentSettings -> dest.from
            is CreateAgent -> dest.from
            is Usage -> dest.from
            is Jobs -> dest.from
            is Projects -> dest.from
            is Project -> dest.from
            is Browser -> dest.from
            is Changes -> dest.from
            is Share -> dest.from
        }
    }
}

sealed class NavEvent {
    data class TabSelected(val tab: NavTab) : NavEvent()
    data class Push(val destination: NavDestination) : NavEvent()
    object Pop : NavEvent()
    object PopToRoot : NavEvent()
    data class Replace(val destination: NavDestination) : NavEvent()
}

@Keep
data class NavState(
    val backStack: List<NavDestination> = listOf(NavDestination.Agents),
    val selectedTab: NavTab = NavTab.Agents,
) {
    val current: NavDestination = backStack.last()
    val canGoBack: Boolean = backStack.size > 1
    val isAtTabRoot: Boolean = backStack.size == 1

    fun reduce(event: NavEvent): NavState = when (event) {
        is NavEvent.TabSelected -> onTabSelected(event.tab)
        is NavEvent.Push -> onPush(event.destination)
        is NavEvent.Pop -> onPop()
        is NavEvent.PopToRoot -> onPopToRoot()
        is NavEvent.Replace -> onReplace(event.destination)
    }

    private fun onTabSelected(tab: NavTab): NavState {
        val tabDest = NavDestination.toDestination(tab)
        return if (current == tabDest) {
            copy(backStack = listOf(tabDest), selectedTab = tab)
        } else {
            copy(backStack = listOf(tabDest), selectedTab = tab)
        }
    }

    private fun onPush(destination: NavDestination): NavState {
        val newTab = NavDestination.selectedTabOf(destination)
        return copy(backStack = backStack + destination, selectedTab = newTab)
    }

    private fun onPop(): NavState {
        if (backStack.size <= 1) return this
        val newStack = backStack.dropLast(1)
        val newTab = NavDestination.selectedTabOf(newStack.last())
        return copy(backStack = newStack, selectedTab = newTab)
    }

    private fun onPopToRoot(): NavState {
        val root = backStack.first()
        val tab = when (root) {
            is NavDestination.Agents -> NavTab.Agents
            is NavDestination.Asks -> NavTab.Asks
            is NavDestination.Memory -> NavTab.Memory
            is NavDestination.Settings -> NavTab.Settings
            else -> selectedTab
        }
        return copy(backStack = listOf(root), selectedTab = tab)
    }

    private fun onReplace(destination: NavDestination): NavState {
        if (backStack.isEmpty()) return copy(backStack = listOf(destination))
        return copy(backStack = backStack.dropLast(1) + destination)
    }

    fun toBundle(): Bundle = Bundle().apply {
        putString("backStack", encodeBackStack(backStack))
        putInt("selectedTab", selectedTab.ordinal)
    }

    companion object {
        val Saver: androidx.compose.runtime.saveable.Saver<NavState, Bundle> = androidx.compose.runtime.saveable.Saver(
            save = { it.toBundle() },
            restore = { fromBundle(it) }
        )

        fun fromBundle(bundle: Bundle?): NavState = bundle?.let {
            val backStackJson = it.getString("backStack") ?: "[]"
            val backStack = decodeBackStack(backStackJson)
            val selectedTab = NavTab.values()[it.getInt("selectedTab", 0)]
            NavState(backStack, selectedTab)
        } ?: NavState()
    }
}

private fun encodeBackStack(list: List<NavDestination>): String {
    val elements = list.map { dest ->
        when (dest) {
            is NavDestination.Agents -> "Agents"
            is NavDestination.Asks -> "Asks"
            is NavDestination.Memory -> "Memory"
            is NavDestination.Settings -> "Settings"
            is NavDestination.Node -> "Node:${dest.from.name}"
            is NavDestination.Chat -> "Chat:${dest.agentId}:${dest.from.name}"
            is NavDestination.AgentSettings -> "AgentSettings:${dest.agentId}:${dest.from.name}"
            is NavDestination.CreateAgent -> "CreateAgent:${dest.from.name}"
            is NavDestination.Usage -> "Usage:${dest.from.name}:${dest.segment.name}:${dest.agentFilter ?: ""}"
            is NavDestination.Jobs -> "Jobs:${dest.from.name}"
            is NavDestination.Projects -> "Projects:${dest.from.name}"
            is NavDestination.Project -> "Project:${dest.projectId}:${dest.from.name}"
            is NavDestination.Browser -> "Browser:${dest.taskId}:${dest.from.name}"
            is NavDestination.Changes -> "Changes:${dest.projectId}:${dest.sessionId}:${dest.from.name}"
            is NavDestination.Share -> "Share:${dest.from.name}"
        }
    }
    return "[" + elements.joinToString(",") { "\"$it\"" } + "]"
}

internal fun decodeBackStack(jsonString: String): List<NavDestination> {
    // Simple JSON array parsing: ["Agents", "Chat:agent-1:Agents", ...]
    val content = jsonString.trim()
    if (content == "[]") return emptyList()
    val elements = jsonString
        .removePrefix("[")
        .removeSuffix("]")
        .split(",")
        .map { it.trim().removePrefix("\"").removeSuffix("\"") }
    return elements.map { str ->
        val parts = str.split(":")
        when (parts[0]) {
            "Agents" -> NavDestination.Agents
            "Asks" -> NavDestination.Asks
            "Memory" -> NavDestination.Memory
            "Settings" -> NavDestination.Settings
            "Node" -> NavDestination.Node(NavTab.valueOf(parts[1]))
            "Chat" -> NavDestination.Chat(parts[1], NavTab.valueOf(parts[2]))
            "AgentSettings" -> NavDestination.AgentSettings(parts[1], NavTab.valueOf(parts[2]))
            "CreateAgent" -> NavDestination.CreateAgent(NavTab.valueOf(parts[1]))
            "Usage" -> NavDestination.Usage(
                    NavTab.valueOf(parts[1]),
                    parts.getOrNull(2)?.let { runCatching { UsageSegment.valueOf(it) }.getOrNull() } ?: UsageSegment.WEEK,
                    if (parts.size > 3 && parts[3].isNotBlank()) parts[3] else null,
                )
            "Jobs" -> NavDestination.Jobs(NavTab.valueOf(parts[1]))
            "Projects" -> NavDestination.Projects(NavTab.valueOf(parts[1]))
            "Project" -> NavDestination.Project(parts[1], NavTab.valueOf(parts[2]))
            "Browser" -> NavDestination.Browser(parts[1], NavTab.valueOf(parts[2]))
            "Changes" -> NavDestination.Changes(parts[1], parts[2], NavTab.valueOf(parts[3]))
            "Share" -> NavDestination.Share(NavTab.valueOf(parts[1]))
            else -> NavDestination.Agents
        }
    }
}