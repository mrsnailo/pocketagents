package com.pocketagents.supervisor

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PauseManagerTest {

    @org.junit.Before
    fun setUp() {
        PauseManager.resetForTest()
    }

    @Test
    fun `starts unpaused`() {
        assertFalse(PauseManager.isPaused)
    }

    @Test
    fun `toggle switches from unpaused to paused`() {
        assertFalse(PauseManager.isPaused)
        val result = PauseManager.toggle()
        assertTrue(result)
        assertTrue(PauseManager.isPaused)
    }

    @Test
    fun `toggle switches from paused to unpaused`() {
        PauseManager.toggle()
        assertTrue(PauseManager.isPaused)
        val result = PauseManager.toggle()
        assertFalse(result)
        assertFalse(PauseManager.isPaused)
    }

    @Test
    fun `pause sets state to paused`() {
        assertFalse(PauseManager.isPaused)
        assertTrue(PauseManager.pause())
        assertTrue(PauseManager.isPaused)
        assertFalse(PauseManager.pause()) // already paused, no change
    }

    @Test
    fun `resume sets state to unpaused`() {
        PauseManager.toggle()
        assertTrue(PauseManager.isPaused)
        assertTrue(PauseManager.resume())
        assertFalse(PauseManager.isPaused)
        assertFalse(PauseManager.resume()) // already unpaused, no change
    }

    @Test
    fun `toggle is idempotent across multiple calls`() {
        assertFalse(PauseManager.isPaused)
        PauseManager.toggle()
        PauseManager.toggle()
        assertFalse(PauseManager.isPaused)
        PauseManager.toggle()
        assertTrue(PauseManager.isPaused)
    }

    @Test
    fun `resetForTest restores unpaused state`() {
        PauseManager.toggle()
        assertTrue(PauseManager.isPaused)
        PauseManager.resetForTest()
        assertFalse(PauseManager.isPaused)
    }
}
