package com.pocketagents.unit

import com.pocketagents.ui.theme.color.Blend
import org.junit.Assert.assertEquals
import org.junit.Test

/*
 * Expected values generated with official
 * @material/material-color-utilities@<installed> Blend.harmonize for the same
 * ARGB pairs (bit-exact expectation).
 */
class McuHarmonizeTest {

    private data class Pair(
        val design: Int,
        val source: Int,
        val expected: Int,
    )

    private val fixtures = listOf(
        Pair(0xFFE0892B.toInt(), 0xFF2E6B5B.toInt(), 0xFFD29113.toInt()),
        Pair(0xFFE0892B.toInt(), 0xFF2F5F8A.toInt(), 0xFFEA8246.toInt()),
        Pair(0xFFE0892B.toInt(), 0xFF5A6B2E.toInt(), 0xFFD29113.toInt()),
        Pair(0xFFE0892B.toInt(), 0xFF8E4A5C.toInt(), 0xFFEA8246.toInt()),
        Pair(0xFFE0892B.toInt(), 0xFF4F5B92.toInt(), 0xFFEA8246.toInt()),
        Pair(0xFFE0892B.toInt(), 0xFF4A6572.toInt(), 0xFFD29113.toInt()),
        Pair(0xFF4285F4.toInt(), 0xFF167D7D.toInt(), 0xFF008DE1.toInt()),
        Pair(0xFFFF0000.toInt(), 0xFF0000FF.toInt(), 0xFFFB0057.toInt()),
        Pair(0xFF9A3412.toInt(), 0xFF056449.toInt(), 0xFF8D4100.toInt()),
        Pair(0xFF94D82D.toInt(), 0xFF7048E8.toInt(), 0xFF57DF5F.toInt()),
        Pair(0xFF0000FF.toInt(), 0xFFFFC400.toInt(), 0xFF5700DC.toInt()),
    )

    @Test
    fun harmonizeMatchesMcuReference() {
        for (pair in fixtures) {
            assertEquals(
                "harmonize(0x%08X, 0x%08X)".format(pair.design, pair.source),
                pair.expected,
                Blend.harmonize(pair.design, pair.source),
            )
        }
    }
}
