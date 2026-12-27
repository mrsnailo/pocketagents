package com.pocketagents.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectionBannerTrackerTest {
    private val tracker = ConnectionBannerTracker()

    @Test
    fun `connected bridge never shows the banner`() {
        assertEquals(ConnectionBannerKind.HIDDEN, tracker.update(0, "ACTIVE", bridgeConnected = true, connectFailures = 0))
        assertFalse(tracker.isTiming)
    }

    @Test
    fun `normal sleep and wake are not errors`() {
        for (state in listOf("ASLEEP", "SLEEPING", "WAKING", "WAITING_APPROVAL", null)) {
            assertEquals(state.toString(), ConnectionBannerKind.HIDDEN, tracker.update(0, state, false, 0))
            assertEquals(state.toString(), ConnectionBannerKind.HIDDEN, tracker.update(60_000, state, false, 50))
            assertFalse(tracker.isTiming)
        }
    }

    @Test
    fun `short disconnect within the grace window never flickers the banner`() {
        assertEquals(ConnectionBannerKind.HIDDEN, tracker.update(1_000, "ACTIVE", false, 0))
        assertTrue(tracker.isTiming)
        assertEquals(ConnectionBannerKind.HIDDEN, tracker.update(1_000 + ConnectionBannerTracker.GRACE_MS - 1, "ACTIVE", false, 0))
        assertEquals(ConnectionBannerKind.HIDDEN, tracker.update(2_400, "ACTIVE", true, 0))
        // A new drop restarts the grace window from scratch.
        assertEquals(ConnectionBannerKind.HIDDEN, tracker.update(5_000, "ACTIVE", false, 0))
        assertEquals(ConnectionBannerKind.HIDDEN, tracker.update(6_000, "ACTIVE", false, 0))
    }

    @Test
    fun `sustained disconnect shows reconnecting then unreachable after repeated failures`() {
        tracker.update(0, "ACTIVE", false, 4)
        assertEquals(ConnectionBannerKind.RECONNECTING, tracker.update(1_500, "ACTIVE", false, 4))
        assertEquals(ConnectionBannerKind.RECONNECTING, tracker.update(3_000, "IDLE", false, 6))
        assertEquals("failures count from the drop, not lifetime", ConnectionBannerKind.UNREACHABLE, tracker.update(4_000, "ACTIVE", false, 7))
    }

    @Test
    fun `escalates on time alone when failures are not reported`() {
        tracker.update(0, "ACTIVE", false, 0)
        assertEquals(ConnectionBannerKind.RECONNECTING, tracker.update(9_999, "ACTIVE", false, 0))
        assertEquals(ConnectionBannerKind.UNREACHABLE, tracker.update(ConnectionBannerTracker.UNREACHABLE_AFTER_MS, "ACTIVE", false, 0))
    }

    @Test
    fun `reconnect hides the banner and going to sleep clears it`() {
        tracker.update(0, "ACTIVE", false, 0)
        assertEquals(ConnectionBannerKind.UNREACHABLE, tracker.update(20_000, "ACTIVE", false, 0))
        assertEquals(ConnectionBannerKind.HIDDEN, tracker.update(20_100, "ACTIVE", true, 0))
        tracker.update(30_000, "ACTIVE", false, 0)
        assertEquals(ConnectionBannerKind.RECONNECTING, tracker.update(32_000, "ACTIVE", false, 0))
        assertEquals(ConnectionBannerKind.HIDDEN, tracker.update(32_500, "SLEEPING", false, 0))
    }

    @Test
    fun `retry gives a fresh window before escalating again`() {
        tracker.update(0, "ACTIVE", false, 0)
        assertEquals(ConnectionBannerKind.UNREACHABLE, tracker.update(12_000, "ACTIVE", false, 5))
        tracker.restart(12_000, 5)
        assertEquals(ConnectionBannerKind.RECONNECTING, tracker.update(12_100, "ACTIVE", false, 5))
        assertEquals(ConnectionBannerKind.UNREACHABLE, tracker.update(12_200, "ACTIVE", false, 8))
    }

    @Test
    fun `copy matches the banner state`() {
        assertNull(connectionBannerCopy(ConnectionBannerKind.HIDDEN))
        assertEquals("Reconnecting to your agents…", connectionBannerCopy(ConnectionBannerKind.RECONNECTING)!!.message)
        assertFalse(connectionBannerCopy(ConnectionBannerKind.RECONNECTING)!!.showDetails)
        assertEquals("Can't reach your agents", connectionBannerCopy(ConnectionBannerKind.UNREACHABLE)!!.message)
        assertTrue(connectionBannerCopy(ConnectionBannerKind.UNREACHABLE)!!.showDetails)
    }
}
