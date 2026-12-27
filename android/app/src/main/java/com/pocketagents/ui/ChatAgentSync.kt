package com.pocketagents.ui

/** What the open chat must do so its header, messages and view-model selection agree. */
enum class ChatAgentSync { NONE, SELECT_NAV_AGENT, LEAVE }

/**
 * The chat screen shows the agent named by its nav destination, while the messages come
 * from the view-model's selected agent. The view-model moves its selection on its own when
 * the selected agent disappears (deleted, or missing from a fresh agents list), which used
 * to leave another agent's chat under this agent's header. Keep them in step: reselect the
 * nav agent when it still exists, and leave the chat when it is gone.
 */
fun chatAgentSync(navAgentId: String, vmAgentId: String, agentIds: List<String>): ChatAgentSync = when {
    agentIds.isEmpty() -> ChatAgentSync.NONE // agents not loaded yet
    navAgentId !in agentIds -> ChatAgentSync.LEAVE
    vmAgentId != navAgentId -> ChatAgentSync.SELECT_NAV_AGENT
    else -> ChatAgentSync.NONE
}

/** Header name while the agent is unknown: never the raw agent id. */
fun chatAgentFallbackName(agentId: String): String =
    if (agentId.startsWith("agent-")) agentId.removePrefix("agent-").replace('-', ' ').replaceFirstChar { it.uppercase() } else "Agent"
