package com.pocketagents.ui.home

import com.pocketagents.supervisor.LifecycleState
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * The one status the owner sees (R5): Ready, Working or Paused. The runtime lifecycle
 * (asleep, waking, idle, going to sleep) stays behind it: agents start on their own when a
 * message or a schedule needs them, so a sleeping runtime is simply Ready.
 */
enum class AgentStatus(val label: String) {
    READY("Ready"),
    WORKING("Working"),
    /** A turn waits on the owner's approval: nothing moves until they decide. */
    NEEDS_YOU("Needs you"),
    PAUSED("Paused");

    companion object {
        /**
         * [workingAgents] are the agents with a chat turn running (from the turns this app sees);
         * [queued] is true while a sent message waits for the runtime to start.
         */
        fun of(paused: Boolean, workingAgents: List<String>, queued: Boolean = false, pendingAsks: Int = 0): AgentStatus = when {
            paused -> PAUSED
            pendingAsks > 0 -> NEEDS_YOU
            workingAgents.isNotEmpty() || queued -> WORKING
            else -> READY
        }

        /** The shape the status orb takes; the lifecycle only matters while a turn starts. */
        fun shapeState(status: AgentStatus, lifecycle: LifecycleState): LifecycleState = when (status) {
            PAUSED -> LifecycleState.ASLEEP
            WORKING, NEEDS_YOU -> if (lifecycle == LifecycleState.WAKING) LifecycleState.WAKING else LifecycleState.ACTIVE
            READY -> if (lifecycle == LifecycleState.IDLE || lifecycle == LifecycleState.ACTIVE) LifecycleState.IDLE else LifecycleState.ASLEEP
        }

        private val time: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.US)

        /** One plain line under the status word. Never names the runtime or its lifecycle. */
        fun detail(
            status: AgentStatus,
            workingAgents: List<String>,
            nextRunAt: Long? = null,
            nowMillis: Long = System.currentTimeMillis(),
        ): String = when (status) {
            PAUSED -> "Nothing new starts until you resume"
            NEEDS_YOU -> "An agent is waiting for your answer in Asks"
            WORKING -> when (workingAgents.distinct().size) {
                0 -> "Starting to answer"
                1 -> "${workingAgents.first()} is working"
                2 -> "${workingAgents.distinct()[0]} and ${workingAgents.distinct()[1]} are working"
                else -> "${workingAgents.distinct().size} agents are working"
            }
            READY -> {
                val next = nextRunAt?.takeIf { it > nowMillis }
                    ?.let { Instant.ofEpochMilli(it).atZone(ZoneId.systemDefault()).format(time) }
                if (next != null) "Send a message and an agent starts. Next scheduled run at $next."
                else "Send a message and an agent starts."
            }
        }
    }
}
