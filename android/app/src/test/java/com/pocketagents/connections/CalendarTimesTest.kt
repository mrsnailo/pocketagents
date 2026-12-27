package com.pocketagents.connections

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId

class CalendarTimesTest {
    private val dhaka = ZoneId.of("Asia/Dhaka") // UTC+6, no daylight saving

    @Test
    fun `times without an offset are phone time, with one they are exact`() {
        val local = CalendarTimes.parse("2026-11-13T09:30", dhaka)!!
        assertEquals(false, local.allDay)
        assertEquals(java.time.Instant.parse("2026-11-13T03:30:00Z").toEpochMilli(), local.millis)
        assertEquals(local.millis, CalendarTimes.parse("2026-11-13T03:30Z", dhaka)!!.millis)
        assertEquals(local.millis, CalendarTimes.parse("2026-11-13T09:30:00+06:00", dhaka)!!.millis)
        assertNull(CalendarTimes.parse("13/11/2026", dhaka))
        assertNull(CalendarTimes.parse("2026-02-30", dhaka))
    }

    @Test
    fun `dates are all-day at UTC midnight and shown back as the same day`() {
        val day = CalendarTimes.parse("2026-11-13", dhaka)!!
        assertTrue(day.allDay)
        assertEquals(java.time.Instant.parse("2026-11-13T00:00:00Z").toEpochMilli(), day.millis)
        assertEquals("2026-11-13", CalendarTimes.format(day.millis, true, dhaka))
        // One all-day event: stored end is the next day, shown end is the same day.
        val (start, end) = CalendarTimes.span(day, null)!!
        assertEquals(CalendarTimes.DAY_MS, end - start)
        assertEquals("2026-11-13", CalendarTimes.formatEnd(end, true, dhaka))
        val (_, threeDays) = CalendarTimes.span(day, CalendarTimes.parse("2026-11-15", dhaka))!!
        assertEquals("2026-11-15", CalendarTimes.formatEnd(threeDays, true, dhaka))
    }

    @Test
    fun `a missing end is one hour, mixed or backwards spans are refused`() {
        val start = CalendarTimes.parse("2026-11-13T09:30", dhaka)!!
        val (from, to) = CalendarTimes.span(start, null)!!
        assertEquals(3_600_000L, to - from)
        assertEquals("2026-11-13T10:30", CalendarTimes.format(to, false, dhaka))
        assertNull(CalendarTimes.span(start, CalendarTimes.parse("2026-11-13", dhaka)))
        assertNull(CalendarTimes.span(start, CalendarTimes.parse("2026-11-13T09:00", dhaka)))
    }

    @Test
    fun `search range defaults to a week and a date as end covers that day`() {
        val now = java.time.Instant.parse("2026-11-13T06:00:00Z").toEpochMilli()
        val (a, b) = CalendarTimes.range(null, null, dhaka, now)!!
        assertEquals(now, a)
        assertEquals(7 * CalendarTimes.DAY_MS, b - a)
        val (c, d) = CalendarTimes.range("2026-11-13", "2026-11-13", dhaka, now)!!
        assertEquals("2026-11-13T00:00", CalendarTimes.format(c, false, dhaka))
        assertEquals("2026-11-14T00:00", CalendarTimes.format(d, false, dhaka))
        assertNull(CalendarTimes.range("2026-11-14", "2026-11-13T08:00", dhaka, now))
        assertNull(CalendarTimes.range("soon", null, dhaka, now))
        val (e, f) = CalendarTimes.range("2026-01-01", "2028-01-01", dhaka, now)!!
        assertEquals(366 * CalendarTimes.DAY_MS, f - e)
    }
}
