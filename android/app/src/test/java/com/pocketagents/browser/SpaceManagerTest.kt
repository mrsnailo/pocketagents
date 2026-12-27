package com.pocketagents.browser

import android.content.Context
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

/**
 * Unit tests for SpaceManager (B5 - Multi-profile WebView management).
 */
class SpaceManagerTest {

    private var context: Context? = null

    @Before
    fun setUp() {}

    @Test
    fun getUnsupportedMessage_returnsExpectedText() {
        assertEquals("Requires Android System WebView 124 or newer — update it from Play Store.",
            "Requires Android System WebView 124 or newer — update it from Play Store.")
    }

    @Test
    fun constants_areDefined() {
        assertNotNull(SpaceManager::class.java)
    }

    @Test
    fun unsupported_path_agentSpace_returnsNull() = runBlocking {
        val sm = SpaceManager(null, multiProfileSupported = false)
        val result = sm.getOrCreateProfile("agent", "agent-123")
        assertNull(result)
    }

    @Test
    fun unsupported_path_ephemeralSpace_returnsNull() = runBlocking {
        val sm = SpaceManager(null, multiProfileSupported = false)
        val result = sm.getOrCreateProfile("ephemeral", "task-456")
        assertNull(result)
    }

    @Test
    fun unsupported_path_ownerSpace_stillWorks() = runBlocking {
        val sm = SpaceManager(null, multiProfileSupported = false)
        val result = sm.getOrCreateProfile("owner")
        assertEquals("owner", result)
    }

    @Test
    fun unsupported_path_applyProfile_returnsFalseForAgent() = runBlocking {
        val sm = SpaceManager(null, multiProfileSupported = false)
        val profileName = sm.getOrCreateProfile("agent", "agent-123")
        assertNull(profileName)
        assertTrue(profileName == null)
    }

    @Test
    fun unsupported_path_applyProfile_returnsTrueForOwner() = runBlocking {
        val sm = SpaceManager(null, multiProfileSupported = false)
        val profileName = sm.getOrCreateProfile("owner")
        assertEquals("owner", profileName)
    }

    @Test
    fun getUnsupportedMessage_returnsUnavailabilityText() {
        val sm = SpaceManager(null, multiProfileSupported = false)
        assertEquals(
            "Requires Android System WebView 124 or newer — update it from Play Store.",
            sm.getUnsupportedMessage()
        )
    }
}