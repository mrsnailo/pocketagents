package com.pocketagents.ui

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class InboxFormattingTest {
    private val utc = ZoneId.of("UTC")
    private fun epoch(iso: String) = Instant.parse(iso).toEpochMilli()

    @Test fun yesterdayAcrossYearBoundary() {
        assertEquals("YDAY", formatConversationTime(epoch("2025-12-31T23:59:00Z"), epoch("2026-01-01T00:01:00Z"), utc))
    }

    @Test fun sameDayUses24HourClockAndOlderUsesWeekday() {
        val now = epoch("2026-11-04T20:00:00Z")
        assertEquals("18:05", formatConversationTime(epoch("2026-11-04T18:05:00Z"), now, utc))
        assertEquals("MON", formatConversationTime(epoch("2026-11-02T18:05:00Z"), now, utc))
        assertEquals("—", formatConversationTime(0, now, utc))
    }

    @Test fun yesterdayUsesLocalCalendarInsteadOf24HourDifference() {
        // New York's fall-back Sunday is 25 hours long. Saturday remains yesterday.
        val zone = ZoneId.of("America/New_York")
        assertEquals("YDAY", formatConversationTime(epoch("2026-10-31T04:30:00Z"), epoch("2026-11-02T04:30:00Z"), zone))
    }

    @Test fun countdownDistinguishesUnknownAndOverdueSchedules() {
        assertEquals("—:—:—", formatWakeCountdown(null, 1000))
        assertEquals("0:00:00", formatWakeCountdown(1000, 2000))
        assertEquals("7:11:47", formatWakeCountdown(1000 + 25_907_000L, 1000))
        assertEquals("25:00:00", formatWakeCountdown(90_000_000L, 0))
    }
}
