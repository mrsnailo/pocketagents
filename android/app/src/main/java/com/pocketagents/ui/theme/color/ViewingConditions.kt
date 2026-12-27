package com.pocketagents.ui.theme.color

import kotlin.math.exp
import kotlin.math.pow
import kotlin.math.sqrt

/*
 * Faithful port of @material/material-color-utilities ViewingConditions (TS).
 * Only the default-construction path is ported; the solver and CAM16.fromInt
 * use ViewingConditions.DEFAULT and their code inlines the rest.
 */
class McuViewingConditions(
    val n: Double,
    val aw: Double,
    val nbb: Double,
    val ncb: Double,
    val c: Double,
    val nc: Double,
    val rgbD: DoubleArray,
    val fl: Double,
    val fLRoot: Double,
    val z: Double,
) {
    companion object {
        val DEFAULT: McuViewingConditions = make(
            whitePoint = WHITE_POINT_D65,
            adaptingLuminance = (200.0 / Math.PI) * mcuYFromLstar(50.0) / 100.0,
            backgroundLstar = 50.0,
            surround = 2.0,
            discountingIlluminant = false,
        )

        fun make(
            whitePoint: DoubleArray,
            adaptingLuminance: Double,
            backgroundLstar: Double,
            surround: Double,
            discountingIlluminant: Boolean,
        ): McuViewingConditions {
            val xyz = whitePoint
            val rW = xyz[0] * 0.401288 + xyz[1] * 0.650173 + xyz[2] * -0.051461
            val gW = xyz[0] * -0.250268 + xyz[1] * 1.204414 + xyz[2] * 0.045854
            val bW = xyz[0] * -0.002079 + xyz[1] * 0.048952 + xyz[2] * 0.953127
            val f = 0.8 + surround / 10.0
            val c = if (f >= 0.9) {
                lerp(0.59, 0.69, (f - 0.9) * 10.0)
            } else {
                lerp(0.525, 0.59, (f - 0.8) * 10.0)
            }           
            var d = if (discountingIlluminant) {
                1.0
            } else {
                f * (1.0 - (1.0 / 3.6) * exp((-adaptingLuminance - 42.0) / 92.0))
            }
            d = when {
                d > 1.0 -> 1.0
                d < 0.0 -> 0.0
                else -> d
            }
            val nc = f
            val rgbD = doubleArrayOf(
                d * (100.0 / rW) + 1.0 - d,
                d * (100.0 / gW) + 1.0 - d,
                d * (100.0 / bW) + 1.0 - d,
            )
            val k = 1.0 / (5.0 * adaptingLuminance + 1.0)
            val k4 = k * k * k * k
            val k4F = 1.0 - k4
            val fl = k4 * adaptingLuminance +
                0.1 * k4F * k4F * Math.cbrt(5.0 * adaptingLuminance)
            val n = mcuYFromLstar(backgroundLstar) / whitePoint[1]
            val z = 1.48 + sqrt(n)
            val nbb = 0.725 / Math.pow(n, 0.2)
            val ncb = nbb
            val rgbAFactors = arrayOf(
                Math.pow(fl * rgbD[0] * rW / 100.0, 0.42),
                Math.pow(fl * rgbD[1] * gW / 100.0, 0.42),
                Math.pow(fl * rgbD[2] * bW / 100.0, 0.42),
            )
            val rgbA = arrayOf(
                400.0 * rgbAFactors[0] / (rgbAFactors[0] + 27.13),
                400.0 * rgbAFactors[1] / (rgbAFactors[1] + 27.13),
                400.0 * rgbAFactors[2] / (rgbAFactors[2] + 27.13),
            )
            val aw = (2.0 * rgbA[0] + rgbA[1] + 0.05 * rgbA[2]) * nbb
            return McuViewingConditions(
                n, aw, nbb, ncb, c, nc, rgbD, fl, Math.pow(fl, 0.25), z,
            )
        }

        private fun lerp(start: Double, stop: Double, amount: Double): Double =
            start + (stop - start) * amount
    }
}
