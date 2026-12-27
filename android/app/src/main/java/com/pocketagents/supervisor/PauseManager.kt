package com.pocketagents.supervisor

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Global pause-all state holder (F35).
 *
 * Holds the single source of truth for whether all scheduling and dispatch
 * loops are halted. Exposes observable state via [pausedFlow] for Compose.
 */
object PauseManager {
    private val _pausedFlow = MutableStateFlow(false)
    val pausedFlow: StateFlow<Boolean> = _pausedFlow.asStateFlow()

    /** Whether pause-all is currently active. */
    val isPaused: Boolean
        get() = _pausedFlow.value

    /**
     * Toggles the pause-all state. Returns the new state after toggling.
     * Fail-safe: always succeeds (never throws).
     */
    fun toggle(): Boolean {
        _pausedFlow.value = !_pausedFlow.value
        return _pausedFlow.value
    }

    /** Forces pause-all on. Returns true if state changed. */
    fun pause(): Boolean {
        if (_pausedFlow.value) return false
        _pausedFlow.value = true
        return true
    }

    /** Forces pause-all off. Returns true if state changed. */
    fun resume(): Boolean {
        if (!_pausedFlow.value) return false
        _pausedFlow.value = false
        return true
    }

    /** Resets to unpaused. Test-only; not for production use. */
    internal fun resetForTest() {
        _pausedFlow.value = false
    }
}
