package com.pocketagents.unit

import androidx.compose.ui.unit.dp
import com.pocketagents.ui.theme.PaGroupedRadii
import com.pocketagents.ui.theme.groupItemRadii
import org.junit.Assert.assertEquals
import org.junit.Test

class PaGroupedShapeTest {

    @Test
    fun `count 1 single item all corners 20dp`() {
        val r = groupItemRadii(0, 1)
        assertEquals(20.dp, r.topStart)
        assertEquals(20.dp, r.topEnd)
        assertEquals(20.dp, r.bottomStart)
        assertEquals(20.dp, r.bottomEnd)
    }

    @Test
    fun `count 2 first item top 20dp bottom 4dp`() {
        val r = groupItemRadii(0, 2)
        assertEquals(20.dp, r.topStart)
        assertEquals(20.dp, r.topEnd)
        assertEquals(4.dp, r.bottomStart)
        assertEquals(4.dp, r.bottomEnd)
    }

    @Test
    fun `count 2 last item top 4dp bottom 20dp`() {
        val r = groupItemRadii(1, 2)
        assertEquals(4.dp, r.topStart)
        assertEquals(4.dp, r.topEnd)
        assertEquals(20.dp, r.bottomStart)
        assertEquals(20.dp, r.bottomEnd)
    }

    @Test
    fun `count 3 first item top 20dp bottom 4dp`() {
        val r = groupItemRadii(0, 3)
        assertEquals(20.dp, r.topStart)
        assertEquals(20.dp, r.topEnd)
        assertEquals(4.dp, r.bottomStart)
        assertEquals(4.dp, r.bottomEnd)
    }

    @Test
    fun `count 3 middle item all 4dp`() {
        val r = groupItemRadii(1, 3)
        assertEquals(4.dp, r.topStart)
        assertEquals(4.dp, r.topEnd)
        assertEquals(4.dp, r.bottomStart)
        assertEquals(4.dp, r.bottomEnd)
    }

    @Test
    fun `count 3 last item top 4dp bottom 20dp`() {
        val r = groupItemRadii(2, 3)
        assertEquals(4.dp, r.topStart)
        assertEquals(4.dp, r.topEnd)
        assertEquals(20.dp, r.bottomStart)
        assertEquals(20.dp, r.bottomEnd)
    }

    @Test
    fun `count 5 first middle last radii`() {
        assertEquals(PaGroupedRadii(20.dp, 20.dp, 4.dp, 4.dp), groupItemRadii(0, 5))
        assertEquals(PaGroupedRadii(4.dp, 4.dp, 4.dp, 4.dp), groupItemRadii(1, 5))
        assertEquals(PaGroupedRadii(4.dp, 4.dp, 4.dp, 4.dp), groupItemRadii(2, 5))
        assertEquals(PaGroupedRadii(4.dp, 4.dp, 4.dp, 4.dp), groupItemRadii(3, 5))
        assertEquals(PaGroupedRadii(4.dp, 4.dp, 20.dp, 20.dp), groupItemRadii(4, 5))
    }
}