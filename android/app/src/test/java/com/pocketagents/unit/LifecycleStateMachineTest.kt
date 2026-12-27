package com.pocketagents.unit

import com.pocketagents.supervisor.LifecycleState
import com.pocketagents.supervisor.LifecycleStateMachine
import com.pocketagents.supervisor.wakeTransitionFor
import org.junit.After
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.Collections
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue

class LifecycleStateMachineTest {

    private lateinit var lsm: LifecycleStateMachine
    // The callback fires on whichever thread wins a transition, so the log must be thread-safe.
    private val transitions = Collections.synchronizedList(mutableListOf<Pair<LifecycleState, LifecycleState>>())

    @Before
    fun setUp() {
        transitions.clear()
        lsm = LifecycleStateMachine { from, to ->
            transitions += Pair(from, to)
        }
        assertEquals(LifecycleState.ASLEEP, lsm.currentState)
        assertTrue(transitions.isEmpty())
    }

    @After
    fun tearDown() {
        transitions.clear()
    }

    // ---- valid transitions ----

    @Test
    fun `ASLEEP to WAKING is valid and reports callback`() {
        assertTrue(lsm.transition(LifecycleState.WAKING))
        assertStateAndCallback(LifecycleState.WAKING, LifecycleState.ASLEEP, LifecycleState.WAKING)
    }

    @Test
    fun `WAKING to ACTIVE is valid`() {
        goTo(LifecycleState.WAKING)
        assertTrue(lsm.transition(LifecycleState.ACTIVE))
        assertStateAndCallback(LifecycleState.ACTIVE, LifecycleState.WAKING, LifecycleState.ACTIVE)
    }

    @Test
    fun `ACTIVE to IDLE is valid`() {
        goToActive()
        assertTrue(lsm.transition(LifecycleState.IDLE))
        assertStateAndCallback(LifecycleState.IDLE, LifecycleState.ACTIVE, LifecycleState.IDLE)
    }

    @Test
    fun `ACTIVE to WAITING_APPROVAL is valid`() {
        goToActive()
        assertTrue(lsm.transition(LifecycleState.WAITING_APPROVAL))
        assertStateAndCallback(LifecycleState.WAITING_APPROVAL, LifecycleState.ACTIVE, LifecycleState.WAITING_APPROVAL)
    }

    @Test
    fun `ACTIVE to SLEEPING is valid`() {
        goToActive()
        assertTrue(lsm.transition(LifecycleState.SLEEPING))
        assertStateAndCallback(LifecycleState.SLEEPING, LifecycleState.ACTIVE, LifecycleState.SLEEPING)
    }

    @Test
    fun `IDLE to ACTIVE is valid`() {
        goToIdle()
        assertTrue(lsm.transition(LifecycleState.ACTIVE))
        assertStateAndCallback(LifecycleState.ACTIVE, LifecycleState.IDLE, LifecycleState.ACTIVE)
    }

    @Test
    fun `IDLE to SLEEPING is valid`() {
        goToIdle()
        assertTrue(lsm.transition(LifecycleState.SLEEPING))
        assertStateAndCallback(LifecycleState.SLEEPING, LifecycleState.IDLE, LifecycleState.SLEEPING)
    }

    @Test
    fun `SLEEPING to ASLEEP is valid`() {
        goToSleeping()
        assertTrue(lsm.transition(LifecycleState.ASLEEP))
        assertStateAndCallback(LifecycleState.ASLEEP, LifecycleState.SLEEPING, LifecycleState.ASLEEP)
    }

    @Test
    fun `WAITING_APPROVAL to WAKING is valid`() {
        goToWaitingApproval()
        assertTrue(lsm.transition(LifecycleState.WAKING))
        assertStateAndCallback(LifecycleState.WAKING, LifecycleState.WAITING_APPROVAL, LifecycleState.WAKING)
    }

    @Test
    fun `WAITING_APPROVAL to ASLEEP is valid`() {
        goToWaitingApproval()
        assertTrue(lsm.transition(LifecycleState.ASLEEP))
        assertStateAndCallback(LifecycleState.ASLEEP, LifecycleState.WAITING_APPROVAL, LifecycleState.ASLEEP)
    }

    @Test
    fun `full lifecycle cycle executes all callbacks in order`() {
        assertTrue(lsm.transition(LifecycleState.WAKING))
        assertTrue(lsm.transition(LifecycleState.ACTIVE))
        assertTrue(lsm.transition(LifecycleState.IDLE))
        assertTrue(lsm.transition(LifecycleState.SLEEPING))
        assertTrue(lsm.transition(LifecycleState.ASLEEP))
        assertEquals(
            listOf(
                Pair(LifecycleState.ASLEEP, LifecycleState.WAKING),
                Pair(LifecycleState.WAKING, LifecycleState.ACTIVE),
                Pair(LifecycleState.ACTIVE, LifecycleState.IDLE),
                Pair(LifecycleState.IDLE, LifecycleState.SLEEPING),
                Pair(LifecycleState.SLEEPING, LifecycleState.ASLEEP)
            ),
            transitions
        )
        assertEquals(LifecycleState.ASLEEP, lsm.currentState)
    }

    // ---- invalid transitions are rejected without mutating state ----

    @Test
    fun `transition from ASLEEP to anything except WAKING is rejected`() {
        goTo(LifecycleState.ASLEEP)
        assertFalse(lsm.transition(LifecycleState.ACTIVE))
        assertFalse(lsm.transition(LifecycleState.IDLE))
        assertFalse(lsm.transition(LifecycleState.SLEEPING))
        assertFalse(lsm.transition(LifecycleState.WAITING_APPROVAL))
        assertFalse(lsm.transition(LifecycleState.ASLEEP))
        assertEquals(LifecycleState.ASLEEP, lsm.currentState)
        assertTrue(transitions.isEmpty())
    }

    @Test
    fun `failed or cancelled wake suspends then allows a fresh wake`() {
        goTo(LifecycleState.WAKING)
        assertTrue(lsm.transition(LifecycleState.SLEEPING))
        assertTrue(lsm.transition(LifecycleState.ASLEEP))
        assertTrue(lsm.transition(LifecycleState.WAKING))
        assertEquals(LifecycleState.WAKING, lsm.currentState)
    }

    @Test
    fun `transition from WAKING to unsupported states is rejected`() {
        goTo(LifecycleState.WAKING)
        assertFalse(lsm.transition(LifecycleState.IDLE))
        assertFalse(lsm.transition(LifecycleState.WAITING_APPROVAL))
        assertFalse(lsm.transition(LifecycleState.ASLEEP))
        assertFalse(lsm.transition(LifecycleState.WAKING))
        assertEquals(LifecycleState.WAKING, lsm.currentState)
        assertTrue(transitions.isEmpty())
    }

    @Test
    fun `transition from ACTIVE to WAKING is rejected`() {
        goToActive()
        assertFalse(lsm.transition(LifecycleState.WAKING))
        assertEquals(LifecycleState.ACTIVE, lsm.currentState)
        assertTrue(transitions.isEmpty())
    }

    @Test
    fun `transition from IDLE to WAITING_APPROVAL or WAKING is rejected`() {
        goToIdle()
        assertFalse(lsm.transition(LifecycleState.WAITING_APPROVAL))
        assertFalse(lsm.transition(LifecycleState.WAKING))
        assertEquals(LifecycleState.IDLE, lsm.currentState)
        assertTrue(transitions.isEmpty())
    }

    @Test
    fun `transition from SLEEPING to anything except ASLEEP is rejected`() {
        goToSleeping()
        assertFalse(lsm.transition(LifecycleState.ACTIVE))
        assertFalse(lsm.transition(LifecycleState.IDLE))
        assertFalse(lsm.transition(LifecycleState.SLEEPING))
        assertFalse(lsm.transition(LifecycleState.WAKING))
        assertFalse(lsm.transition(LifecycleState.WAITING_APPROVAL))
        assertEquals(LifecycleState.SLEEPING, lsm.currentState)
        assertTrue(transitions.isEmpty())
    }

    @Test
    fun `transition from WAITING_APPROVAL to ACTIVE or IDLE or SLEEPING is rejected`() {
        goToWaitingApproval()
        assertFalse(lsm.transition(LifecycleState.ACTIVE))
        assertFalse(lsm.transition(LifecycleState.IDLE))
        assertFalse(lsm.transition(LifecycleState.SLEEPING))
        assertEquals(LifecycleState.WAITING_APPROVAL, lsm.currentState)
        assertTrue(transitions.isEmpty())
    }

    @Test
    fun `self-transition is always rejected`() {
        for (state in LifecycleState.values()) {
            goTo(state)
            assertFalse(lsm.transition(state))
            assertEquals(state, lsm.currentState)
        }
        assertTrue(transitions.isEmpty())
    }

    // ---- wake routing (SupervisorService.ACTION_WAKE) ----

    @Test
    fun `wake from IDLE promotes straight to ACTIVE without a cold start`() {
        goToIdle()
        assertEquals(LifecycleState.ACTIVE, wakeTransitionFor(LifecycleState.IDLE))
        assertTrue(lsm.transition(wakeTransitionFor(LifecycleState.IDLE)!!))
        assertStateAndCallback(LifecycleState.ACTIVE, LifecycleState.IDLE, LifecycleState.ACTIVE)
    }

    @Test
    fun `wake from ASLEEP starts the agent`() {
        assertEquals(LifecycleState.WAKING, wakeTransitionFor(LifecycleState.ASLEEP))
    }

    @Test
    fun `wake while already ACTIVE needs no transition`() {
        assertNull(wakeTransitionFor(LifecycleState.ACTIVE))
    }

    @Test
    fun `wake is a no-op while a transition is in flight or awaiting approval`() {
        assertNull(wakeTransitionFor(LifecycleState.WAKING))
        assertNull(wakeTransitionFor(LifecycleState.SLEEPING))
        assertNull(wakeTransitionFor(LifecycleState.WAITING_APPROVAL))
    }

    // ---- thread safety ----

    @Test
    fun `concurrent transitions from ACTIVE to IDLE allow exactly one success`() {
        goToActive()
        val successCount = AtomicInteger(0)
        val latch = CountDownLatch(1)
        val threads = 20
        val executor: ExecutorService = Executors.newFixedThreadPool(threads)
        try {
            for (i in 0 until threads) {
                executor.submit {
                    latch.await()
                    if (lsm.transition(LifecycleState.IDLE)) successCount.incrementAndGet()
                }
            }
            latch.countDown()
            executor.shutdown()
            assertTrue(executor.awaitTermination(30, TimeUnit.SECONDS))
        } finally {
            executor.shutdownNow()
        }
        assertEquals(1, successCount.get())
        assertEquals(LifecycleState.IDLE, lsm.currentState)
        assertEquals(1, transitions.size)
        assertSame(LifecycleState.ACTIVE, transitions[0].first)
        assertSame(LifecycleState.IDLE, transitions[0].second)
    }

    @Test
    fun `concurrent mixed transitions never corrupt state and callbacks match successes`() {
        goToActive()
        val successCount = AtomicInteger(0)
        val latch = CountDownLatch(1)
        val threads = 16
        val executor: ExecutorService = Executors.newFixedThreadPool(threads)
        val targetStates = listOf(
            LifecycleState.IDLE,
            LifecycleState.WAITING_APPROVAL,
            LifecycleState.SLEEPING,
            LifecycleState.ACTIVE
        )
        try {
            for (i in 0 until threads) {
                val target = targetStates[i % targetStates.size]
                executor.submit {
                    latch.await()
                    if (lsm.transition(target)) successCount.incrementAndGet()
                }
            }
            latch.countDown()
            executor.shutdown()
            assertTrue(executor.awaitTermination(30, TimeUnit.SECONDS))
        } finally {
            executor.shutdownNow()
        }
        assertTrue(lsm.currentState in LifecycleState.values().toList())
        assertEquals(successCount.get(), transitions.size)
        for ((from, to) in transitions) {
            assertTrue(isValid(from, to))
        }
    }

    @Test
    fun `currentState is readable concurrently without corruption`() {
        goToActive()
        val latch = CountDownLatch(1)
        val results = Collections.synchronizedList(mutableListOf<LifecycleState>())
        val executor: ExecutorService = Executors.newFixedThreadPool(8)
        try {
            for (i in 0 until 8) {
                executor.submit {
                    latch.await()
                    for (j in 0 until 100) {
                        synchronized(results) { results += lsm.currentState }
                    }
                }
            }
            latch.countDown()
            executor.shutdown()
            assertTrue(executor.awaitTermination(30, TimeUnit.SECONDS))
        } finally {
            executor.shutdownNow()
        }
        assertEquals(800, results.size)
        assertTrue(results.all { it in LifecycleState.values().toList() })
    }

    // ---- helpers ----

    /** Drives the machine from ASLEEP to `target` along a valid path, then clears the log. */
    private fun goTo(target: LifecycleState) {
        // Re-initialize so every path starts from a clean ASLEEP state.
        lsm = LifecycleStateMachine { from, to ->
            transitions += Pair(from, to)
        }
        val path = when (target) {
            LifecycleState.ASLEEP -> emptyList<LifecycleState>()
            LifecycleState.WAKING -> listOf(LifecycleState.WAKING)
            LifecycleState.ACTIVE -> listOf(LifecycleState.WAKING, LifecycleState.ACTIVE)
            LifecycleState.IDLE -> listOf(LifecycleState.WAKING, LifecycleState.ACTIVE, LifecycleState.IDLE)
            LifecycleState.SLEEPING -> listOf(LifecycleState.WAKING, LifecycleState.ACTIVE, LifecycleState.SLEEPING)
            LifecycleState.WAITING_APPROVAL -> listOf(LifecycleState.WAKING, LifecycleState.ACTIVE, LifecycleState.WAITING_APPROVAL)
        }
        for (step in path) {
            assertTrue("expected $step to be reachable", lsm.transition(step))
        }
        assertEquals(target, lsm.currentState)
        transitions.clear()
    }

    private fun goToActive() = goTo(LifecycleState.ACTIVE)
    private fun goToIdle() = goTo(LifecycleState.IDLE)
    private fun goToSleeping() = goTo(LifecycleState.SLEEPING)
    private fun goToWaitingApproval() = goTo(LifecycleState.WAITING_APPROVAL)

    private fun assertStateAndCallback(expectedState: LifecycleState, from: LifecycleState, to: LifecycleState) {
        assertEquals(expectedState, lsm.currentState)
        assertEquals(1, transitions.size)
        assertSame(from, transitions[0].first)
        assertSame(to, transitions[0].second)
    }

    private fun isValid(from: LifecycleState, to: LifecycleState): Boolean = when (from) {
        LifecycleState.ASLEEP -> to == LifecycleState.WAKING
        LifecycleState.WAKING -> to in setOf(LifecycleState.ACTIVE, LifecycleState.SLEEPING)
        LifecycleState.ACTIVE -> to in setOf(LifecycleState.IDLE, LifecycleState.WAITING_APPROVAL, LifecycleState.SLEEPING)
        LifecycleState.IDLE -> to in setOf(LifecycleState.ACTIVE, LifecycleState.SLEEPING)
        LifecycleState.SLEEPING -> to == LifecycleState.ASLEEP
        LifecycleState.WAITING_APPROVAL -> to in setOf(LifecycleState.WAKING, LifecycleState.ASLEEP)
    }
}
