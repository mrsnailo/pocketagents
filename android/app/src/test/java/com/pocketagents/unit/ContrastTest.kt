package com.pocketagents.unit

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import kotlin.math.max
import kotlin.math.min
import java.lang.Math.pow
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.lang.reflect.Type
import java.util.LinkedHashMap
import java.util.Map

class ContrastTest {

    companion object {
        @JvmStatic
        val JSON_SCHEMES_TYPE: Type = object : TypeToken<LinkedHashMap<String, LinkedHashMap<String, Any>>>() {}.type
    }

    @Test
    fun `all color schemes meet WCAG AA 4_5_1 contrast for onX_slash_X pairs`() {
        val jsonFile = File("../../design/color-schemes.json")
        if (!jsonFile.exists()) fail("design/color-schemes.json not found")

        val jsonContent = jsonFile.readText()
        val gson = Gson()
        @Suppress("UNCHECKED_CAST")
        val jsonSchemes: Map<String, Map<String, Any>> = gson.fromJson(jsonContent, JSON_SCHEMES_TYPE) as Map<String, Map<String, Any>>

        val expectedAccents = listOf("spruce", "ocean", "moss", "rose", "iris", "slate")
        val expectedModes = listOf("light", "dark")

        // WCAG AA requires 4.5:1 for normal text, 3:1 for large text
        // We test the stricter 4.5:1 for all onX/X pairs
        val minContrastRatio = 4.5

        val onXPairs = listOf(
            "on-primary" to "primary",
            "on-primary-container" to "primary-container",
            "on-secondary" to "secondary",
            "on-secondary-container" to "secondary-container",
            "on-tertiary" to "tertiary",
            "on-tertiary-container" to "tertiary-container",
            "on-error" to "error",
            "on-error-container" to "error-container",
            "on-surface" to "surface",
            "on-surface-variant" to "surface-variant",
            "on-surface" to "surface-container-lowest",
            "on-surface" to "surface-container-low",
            "on-surface" to "surface-container",
            "on-surface" to "surface-container-high",
            "on-surface" to "surface-container-highest",
            "on-surface" to "surface-dim",
            "on-surface" to "surface-bright",
            "inverse-on-surface" to "inverse-surface"
        )

        val askPairs = listOf(
            "on-ask" to "ask",
            "on-ask-container" to "ask-container"
        )

        for (accentName in expectedAccents) {
            val jsonAccentObj = jsonSchemes[accentName]
            if (jsonAccentObj == null) fail("Accent $accentName not in JSON")
            val jsonAccent: Map<String, Any> = jsonAccentObj as Map<String, Any>

            for (mode in expectedModes) {
                val jsonModeObj = jsonAccent[mode]
                if (jsonModeObj == null) fail("Mode $mode missing for $accentName")
                val jsonMode: Map<String, Any> = jsonModeObj as Map<String, Any>

                // Test ColorScheme onX/X pairs
                for ((onKey, baseKey) in onXPairs) {
                    val onColorHex = jsonMode[onKey] as? String ?: continue // skip if not present
                    val baseColorHex = jsonMode[baseKey] as? String ?: continue

                    val onColor = parseColor(onColorHex)
                    val baseColor = parseColor(baseColorHex)

                    val ratio = contrastRatio(onColor, baseColor)
                    assertTrue(
                        "$accentName $mode: $onKey/$baseKey contrast ratio $ratio < $minContrastRatio",
                        ratio >= minContrastRatio
                    )
                }

                // Test PaAskTokens onX/X pairs
                for ((onKey, baseKey) in askPairs) {
                    val onColorHex = jsonMode[onKey] as? String ?: continue
                    val baseColorHex = jsonMode[baseKey] as? String ?: continue

                    val onColor = parseColor(onColorHex)
                    val baseColor = parseColor(baseColorHex)

                    val ratio = contrastRatio(onColor, baseColor)
                    assertTrue(
                        "$accentName $mode: $onKey/$baseKey contrast ratio $ratio < $minContrastRatio",
                        ratio >= minContrastRatio
                    )
                }
            }
        }
    }

    private fun parseColor(hex: String): Int {
        val clean = if (hex.startsWith("#")) hex.substring(1) else hex
        val argbHex = if (clean.length == 6) "FF$clean" else clean
        return Color(argbHex.toLong(16)).toArgb()
    }

    private fun contrastRatio(color1: Int, color2: Int): Double {
        val lum1 = luminance(color1)
        val lum2 = luminance(color2)
        val lighter = max(lum1, lum2)
        val darker = min(lum1, lum2)
        return (lighter + 0.05) / (darker + 0.05)
    }

    private fun luminance(argb: Int): Double {
        val r = ((argb shr 16) and 0xFF) / 255.0
        val g = ((argb shr 8) and 0xFF) / 255.0
        val b = (argb and 0xFF) / 255.0

        fun linear(c: Double): Double = if (c <= 0.03928) c / 12.92 else pow((c + 0.055) / 1.055, 2.4)

        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }
}