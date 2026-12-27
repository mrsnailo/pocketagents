package com.pocketagents.ui.home

import com.pocketagents.supervisor.LifecycleState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class AgentStatusTest {
    @Test
    fun `one status from pause and running turns`() {
        assertEquals(AgentStatus.READY, AgentStatus.of(paused = false, workingAgents = emptyList()))
        assertEquals(AgentStatus.WORKING, AgentStatus.of(paused = false, workingAgents = listOf("Lead Gen")))
        assertEquals(AgentStatus.WORKING, AgentStatus.of(paused = false, workingAgents = emptyList(), queued = true))
        assertEquals(AgentStatus.PAUSED, AgentStatus.of(paused = true, workingAgents = listOf("Lead Gen")))
        // A turn waiting on an approval needs the owner, it is not "Working".
        assertEquals(AgentStatus.NEEDS_YOU, AgentStatus.of(paused = false, workingAgents = listOf("Lead Gen"), pendingAsks = 1))
        assertEquals("Needs you", AgentStatus.NEEDS_YOU.label)
    }

    @Test
    fun `detail names agents and never the runtime`() {
        assertEquals("Lead Gen is working", AgentStatus.detail(AgentStatus.WORKING, listOf("Lead Gen", "Lead Gen")))
        assertEquals("A and B are working", AgentStatus.detail(AgentStatus.WORKING, listOf("A", "B")))
        assertEquals("3 agents are working", AgentStatus.detail(AgentStatus.WORKING, listOf("A", "B", "C")))
        assertEquals("Starting to answer", AgentStatus.detail(AgentStatus.WORKING, emptyList()))
        assertEquals("Nothing new starts until you resume", AgentStatus.detail(AgentStatus.PAUSED, emptyList()))
        assertEquals("Send a message and an agent starts.", AgentStatus.detail(AgentStatus.READY, emptyList(), nextRunAt = 10, nowMillis = 20))
        AgentStatus.entries.forEach { s ->
            val line = AgentStatus.detail(s, listOf("A"), nextRunAt = 5_000, nowMillis = 0)
            listOf("node", "runtime", "wake", "asleep").forEach { word -> assertFalse(line, line.lowercase().contains(word)) }
        }
    }

    @Test
    fun `shape follows the status`() {
        assertEquals(LifecycleState.ASLEEP, AgentStatus.shapeState(AgentStatus.READY, LifecycleState.ASLEEP))
        assertEquals(LifecycleState.IDLE, AgentStatus.shapeState(AgentStatus.READY, LifecycleState.ACTIVE))
        assertEquals(LifecycleState.WAKING, AgentStatus.shapeState(AgentStatus.WORKING, LifecycleState.WAKING))
        assertEquals(LifecycleState.ACTIVE, AgentStatus.shapeState(AgentStatus.WORKING, LifecycleState.ASLEEP))
        assertEquals(LifecycleState.ASLEEP, AgentStatus.shapeState(AgentStatus.PAUSED, LifecycleState.ACTIVE))
    }
}
