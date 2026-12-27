package com.pocketagents.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class RunsPlannedLineTest {
    @Test fun pluralizes() {
        assertEquals("Nothing scheduled", runsPlannedLine(0))
        assertEquals("1 run planned today", runsPlannedLine(1))
        assertEquals("2 runs planned today", runsPlannedLine(2))
    }
}
