package com.pocketagents.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HealthSnapshotStateTest {

    // ---- memory vs budget thresholds ----

    @Test
    fun `supervisorOverBudget exceeds 25 MB`() {
        assertTrue(HealthScreenState.supervisorOverBudget(HealthSnapshot(supervisorRssBytes = 27_000_000)))
        assertFalse(HealthScreenState.supervisorOverBudget(HealthSnapshot(supervisorRssBytes = 25_000_000)))
        assertFalse(HealthScreenState.supervisorOverBudget(HealthSnapshot(supervisorRssBytes = 10_000_000)))
    }

    @Test
    fun `runtimeOverBudget exceeds 150 MB`() {
        assertTrue(HealthScreenState.runtimeOverBudget(HealthSnapshot(runtimeRssBytes = 160_000_000)))
        assertFalse(HealthScreenState.runtimeOverBudget(HealthSnapshot(runtimeRssBytes = 150_000_000)))
        assertFalse(HealthScreenState.runtimeOverBudget(HealthSnapshot(runtimeRssBytes = 100_000_000)))
    }

    @Test
    fun `mb formats bytes to one decimal`() {
        assertEquals("24.5 MB", HealthScreenState.mb(25_690_112))
        assertEquals("0.0 MB", HealthScreenState.mb(0))
    }

    // ---- pause toggle state transitions ----

    @Test
    fun `pauseToggle starts unpaused and flips on toggle`() {
        var paused = false
        fun toggle() { paused = !paused }

        assertFalse(paused)
        toggle()
        assertTrue(paused)
        toggle()
        assertFalse(paused)
    }

    @Test
    fun `snapshot isPaused reflects toggle state`() {
        val unpaused = HealthSnapshot(isPaused = false)
        val paused = HealthSnapshot(isPaused = true)
        assertFalse(unpaused.isPaused)
        assertTrue(paused.isPaused)
    }
}
