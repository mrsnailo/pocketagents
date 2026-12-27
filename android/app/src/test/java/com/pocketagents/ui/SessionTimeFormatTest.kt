package com.pocketagents.ui

import java.time.ZoneId
import java.time.ZonedDateTime
import org.junit.Assert.assertEquals
import org.junit.Test

class SessionTimeFormatTest {
    private val zone = ZoneId.of("Asia/Kathmandu")
    private val now = ZonedDateTime.of(2026, 11, 13, 18, 30, 0, 0, zone).toInstant().toEpochMilli()

    private fun at(y: Int, m: Int, d: Int, h: Int, min: Int) =
        ZonedDateTime.of(y, m, d, h, min, 0, 0, zone).toInstant().toEpochMilli()

    @Test fun today() = assertEquals("Today, 09:05", formatSessionTime(at(2026, 11, 13, 9, 5), now, zone))

    @Test fun yesterday() = assertEquals("Yesterday, 23:10", formatSessionTime(at(2026, 11, 12, 23, 10), now, zone))

    @Test fun olderSameYearDoesNotThrow() =
        assertEquals("Nov 5, 14:30", formatSessionTime(at(2026, 11, 5, 14, 30), now, zone))

    @Test fun otherYearIncludesYear() =
        assertEquals("Dec 31 2025, 08:00", formatSessionTime(at(2025, 12, 31, 8, 0), now, zone))

    @Test fun noMessages() = assertEquals("No messages", formatSessionTime(0, now, zone))
}
