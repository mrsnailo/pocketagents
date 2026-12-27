package com.pocketagents.ui.theme.color

import kotlin.math.abs

/* Faithful port of @material/material-color-utilities utils (TS). */

fun mcuSignum(num: Double): Int = when {
    num < 0 -> -1
    num == 0.0 -> 0
    else -> 1
}

fun mcuSanitizeDegreesDouble(degrees: Double): Double {
    var d = degrees % 360.0
    if (d < 0) d += 360.0
    return d
}

fun mcuRotationDirection(from: Double, to: Double): Double {
    val increasingDifference = mcuSanitizeDegreesDouble(to - from)
    return if (increasingDifference <= 180.0) 1.0 else -1.0
}

fun mcuDifferenceDegrees(a: Double, b: Double): Double =
    180.0 - abs(abs(a - b) - 180.0)

fun mcuMatrixMultiply(row: DoubleArray, matrix: Array<DoubleArray>): DoubleArray =
    doubleArrayOf(
        row[0] * matrix[0][0] + row[1] * matrix[0][1] + row[2] * matrix[0][2],
        row[0] * matrix[1][0] + row[1] * matrix[1][1] + row[2] * matrix[1][2],
        row[0] * matrix[2][0] + row[1] * matrix[2][1] + row[2] * matrix[2][2],
    )

fun mcuLinearized(rgbComponent: Int): Double {
    val normalized = rgbComponent / 255.0
    return if (normalized <= 0.040449936) {
        normalized / 12.92 * 100.0
    } else {
        Math.pow((normalized + 0.055) / 1.055, 2.4) * 100.0
    }
}

fun mcuDelinearized(rgbComponent: Double): Int {
    val normalized = rgbComponent / 100.0
    val d = if (normalized <= 0.0031308) {
        normalized * 12.92
    } else {
        1.055 * Math.pow(normalized, 1.0 / 2.4) - 0.055
    }
    return clampInt(0, 255, Math.round(d * 255.0).toInt())
}

private fun clampInt(min: Int, max: Int, value: Int): Int = when {
    value < min -> min
    value > max -> max
    else -> value
}

fun mcuArgbFromRgb(red: Int, green: Int, blue: Int): Int =
    255 shl 24 or (red and 0xFF shl 16) or (green and 0xFF shl 8) or (blue and 0xFF)

fun mcuArgbFromLinrgb(linrgb: DoubleArray): Int =
    mcuArgbFromRgb(mcuDelinearized(linrgb[0]), mcuDelinearized(linrgb[1]), mcuDelinearized(linrgb[2]))

private fun labF(t: Double): Double {
    val e = 216.0 / 24389.0
    val kappa = 24389.0 / 27.0
    return if (t > e) Math.pow(t, 1.0 / 3.0) else (kappa * t + 16) / 116
}

private fun labInvf(ft: Double): Double {
    val e = 216.0 / 24389.0
    val kappa = 24389.0 / 27.0
    val ft3 = ft * ft * ft
    return if (ft3 > e) ft3 else (116 * ft - 16) / kappa
}

fun mcuYFromLstar(lstar: Double): Double =
    100.0 * labInvf((lstar + 16.0) / 116.0)

fun mcuArgbFromLstar(lstar: Double): Int {
    val component = mcuDelinearized(mcuYFromLstar(lstar))
    return mcuArgbFromRgb(component, component, component)
}
fun mcuXyzFromArgb(argb: Int): DoubleArray {
    val r = mcuLinearized(argb shr 16 and 0xFF).toDouble()
    val g = mcuLinearized(argb shr 8 and 0xFF).toDouble()
    val b = mcuLinearized(argb and 0xFF).toDouble()
    return mcuMatrixMultiply(doubleArrayOf(r, g, b), SRGB_TO_XYZ)
}

fun mcuLstarFromArgb(argb: Int): Double {
    val y = mcuXyzFromArgb(argb)[1]
    return 116.0 * labF(y / 100.0) - 16.0
}

val SRGB_TO_XYZ = arrayOf(
    doubleArrayOf(0.41233895, 0.35762064, 0.18051042),
    doubleArrayOf(0.2126, 0.7152, 0.0722),
    doubleArrayOf(0.01932141, 0.11916382, 0.95034478),
)

val WHITE_POINT_D65 = doubleArrayOf(95.047, 100.0, 108.883)

/* HCT (chroma/tone/hue view of a color; constructor path only) */

data class McuHct(
    val hue: Double,
    val chroma: Double,
    val tone: Double,
    val argb: Int,
) {
    companion object {
        fun fromInt(argb: Int): McuHct {
            val cam = McuCam16.fromInt(argb)
            return McuHct(cam.hue, cam.chroma, mcuLstarFromArgb(argb), argb)
        }

        fun from(hue: Double, chroma: Double, tone: Double): McuHct =
            fromInt(HctSolver.solveToInt(hue, chroma, tone))
    }
}

object Blend {
    fun harmonize(designColorArgb: Int, sourceColorArgb: Int): Int {
        val fromHct = McuHct.fromInt(designColorArgb)
        val toHct = McuHct.fromInt(sourceColorArgb)
        val differenceDegrees = mcuDifferenceDegrees(fromHct.hue, toHct.hue)
        val rotationDegrees = Math.min(differenceDegrees * 0.5, 15.0)
        val outputHue = mcuSanitizeDegreesDouble(
            fromHct.hue + rotationDegrees * mcuRotationDirection(fromHct.hue, toHct.hue),
        )
        return HctSolver.solveToInt(outputHue, fromHct.chroma, fromHct.tone)
    }
}
