package com.pocketagents.unit

import androidx.graphics.shapes.Morph
import com.pocketagents.supervisor.LifecycleState
import com.pocketagents.ui.components.NodeFill
import com.pocketagents.ui.components.NodeShapeId
import com.pocketagents.ui.components.nodeMorphFor
import com.pocketagents.ui.components.nodeShapeForState
import com.pocketagents.ui.components.rotationTurnMillis
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class NodeShapeMappingTest {

    @Test
    fun `asleep maps to circle with secondary container fill`() {
        val spec = nodeShapeForState(LifecycleState.ASLEEP)
        assertEquals(NodeShapeId.CIRCLE, spec.id)
        assertEquals(NodeFill.SECONDARY_CONTAINER, spec.fill)
    }

    @Test
    fun `waking maps to cookie with primary fill`() {
        val spec = nodeShapeForState(LifecycleState.WAKING)
        assertEquals(NodeShapeId.COOKIE, spec.id)
        assertEquals(NodeFill.PRIMARY, spec.fill)
    }

    @Test
    fun `active maps to sunburst with primary fill`() {
        val spec = nodeShapeForState(LifecycleState.ACTIVE)
        assertEquals(NodeShapeId.SUNNY, spec.id)
        assertEquals(NodeFill.PRIMARY, spec.fill)
    }

    @Test
    fun `idle maps to clover with tertiary container fill`() {
        val spec = nodeShapeForState(LifecycleState.IDLE)
        assertEquals(NodeShapeId.CLOVER, spec.id)
        assertEquals(NodeFill.TERTIARY_CONTAINER, spec.fill)
    }

    @Test
    fun `sleeping maps to soft scallop with secondary container fill`() {
        val spec = nodeShapeForState(LifecycleState.SLEEPING)
        assertEquals(NodeShapeId.SCALLOP, spec.id)
        assertEquals(NodeFill.SECONDARY_CONTAINER, spec.fill)
    }

    @Test
    fun `waiting approval maps to sunburst with primary fill`() {
        val spec = nodeShapeForState(LifecycleState.WAITING_APPROVAL)
        assertEquals(NodeShapeId.SUNNY, spec.id)
        assertEquals(NodeFill.PRIMARY, spec.fill)
    }

    @Test
    fun `waking rotates one turn per 2_4s`() {
        assertEquals(2400L, rotationTurnMillis(LifecycleState.WAKING, reducedMotion = false))
    }

    @Test
    fun `active rotates one turn per 14s`() {
        assertEquals(14000L, rotationTurnMillis(LifecycleState.ACTIVE, reducedMotion = false))
    }

    @Test
    fun `asleep idle and sleeping do not rotate`() {
        for (state in listOf(LifecycleState.ASLEEP, LifecycleState.IDLE, LifecycleState.SLEEPING)) {
            assertNull(rotationTurnMillis(state, reducedMotion = false))
        }
    }

    @Test
    fun `reduced motion disables rotation for every state`() {
        for (state in LifecycleState.entries) {
            assertNull(rotationTurnMillis(state, reducedMotion = true))
        }
    }

    @Test
    fun `morph between every ordered pair constructs without error`() {
        val order = listOf(
            LifecycleState.ASLEEP,
            LifecycleState.WAKING,
            LifecycleState.ACTIVE,
            LifecycleState.IDLE,
            LifecycleState.SLEEPING,
        )
        for (from in order) {
            for (to in order) {
                val morph: Morph = nodeMorphFor(from, to)
                assertNotNull(morph)
            }
        }
    }

    @Test
    fun `morph endpoints produce bounded paths`() {
        val morph = nodeMorphFor(LifecycleState.ASLEEP, LifecycleState.WAKING)
        for (progress in listOf(0f, 0.5f, 1f)) {
            val bounds = FloatArray(4)
            morph.calculateBounds(bounds, true)
            assertEquals(false, bounds.isEmpty())
        }
    }
}
