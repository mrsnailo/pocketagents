package com.pocketagents.ui.theme.color

import kotlin.math.sqrt

/*
 * Faithful port of @material/material-color-utilities Cam16 (TS).
 * Only fromInt (default viewing conditions) is ported; inverse conversions
 * are inlined in HctSolver like upstream.
 */
class McuCam16 private constructor(
    val hue: Double,
    val chroma: Double,
    val j: Double,
) {
    companion object {
        fun fromInt(argb: Int): McuCam16 {
            val viewingConditions = McuViewingConditions.DEFAULT
            val red = argb shr 16 and 0xFF
            val green = argb shr 8 and 0xFF
            val blue = argb and 0xFF
            val redL = mcuLinearized(red)
            val greenL = mcuLinearized(green)
            val blueL = mcuLinearized(blue)
            val x = 0.41233895 * redL + 0.35762064 * greenL + 0.18051042 * blueL
            val y = 0.2126 * redL + 0.7152 * greenL + 0.0722 * blueL
            val z = 0.01932141 * redL + 0.11916382 * greenL + 0.95034478 * blueL
            val rC = 0.401288 * x + 0.650173 * y - 0.051461 * z
            val gC = -0.250268 * x + 1.204414 * y + 0.045854 * z
            val bC = -0.002079 * x + 0.048952 * y + 0.953127 * z
            val rD = viewingConditions.rgbD[0] * rC
            val gD = viewingConditions.rgbD[1] * gC
            val bD = viewingConditions.rgbD[2] * bC
            val rAF = Math.pow(viewingConditions.fl * Math.abs(rD) / 100.0, 0.42)
            val gAF = Math.pow(viewingConditions.fl * Math.abs(gD) / 100.0, 0.42)
            val bAF = Math.pow(viewingConditions.fl * Math.abs(bD) / 100.0, 0.42)
            val rA = mcuSignum(rD) * 400.0 * rAF / (rAF + 27.13)
            val gA = mcuSignum(gD) * 400.0 * gAF / (gAF + 27.13)
            val bA = mcuSignum(bD) * 400.0 * bAF / (bAF + 27.13)
            val a = (11.0 * rA + -12.0 * gA + bA) / 11.0
            val b = (rA + gA - 2.0 * bA) / 9.0
            val u = (20.0 * rA + 20.0 * gA + 21.0 * bA) / 20.0
            val p2 = (40.0 * rA + 20.0 * gA + bA) / 20.0
            val atan2 = Math.atan2(b, a)
            val atanDegrees = atan2 * 180.0 / Math.PI
            val hue = when {
                atanDegrees < 0 -> atanDegrees + 360.0
                atanDegrees >= 360 -> atanDegrees - 360.0
                else -> atanDegrees
            }
            val ac = p2 * viewingConditions.nbb
            val j = 100.0 *
                Math.pow(ac / viewingConditions.aw, viewingConditions.c * viewingConditions.z)
            @Suppress("UNUSED_VARIABLE")
            val q = 4.0 / viewingConditions.c * sqrt(j / 100.0) *
                (viewingConditions.aw + 4.0) * viewingConditions.fLRoot
            val huePrime = if (hue < 20.14) hue + 360 else hue
            val eHue = 0.25 * (Math.cos(huePrime * Math.PI / 180.0 + 2.0) + 3.8)
            val p1 = 50000.0 / 13.0 * eHue * viewingConditions.nc * viewingConditions.ncb
            @Suppress("UNUSED_VARIABLE")
            val t = p1 * sqrt(a * a + b * b) / (u + 0.305)
            val alpha = Math.pow(t, 0.9) *
                Math.pow(1.64 - Math.pow(0.29, viewingConditions.n), 0.73)
            val c = alpha * sqrt(j / 100.0)
            return McuCam16(hue, c, j)
        }
    }
}
