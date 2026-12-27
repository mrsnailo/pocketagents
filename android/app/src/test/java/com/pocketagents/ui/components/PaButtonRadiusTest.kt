package com.pocketagents.ui.components

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PaButtonRadiusTest {
    @Test fun restingIsPill() = assertEquals(9999.dp, paButtonRadius(0f))

    @Test fun pressedIsTwelve() = assertEquals(12.dp, paButtonRadius(1f))

    @Test fun springOvershootNeverGoesNegative() {
        // 1.0253 produced -240.8 px corners before the clamp (phone crash).
        assertEquals(12.dp, paButtonRadius(1.0253f))
        assertTrue(paButtonRadius(-0.2f).value >= 0f)
        assertEquals(9999.dp, paButtonRadius(-0.2f))
    }
}
