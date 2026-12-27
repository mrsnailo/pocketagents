package com.pocketagents.unit

import androidx.compose.material3.ColorScheme
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.pocketagents.ui.theme.PaAccentColors
import com.pocketagents.ui.theme.PaAccentSchemes
import com.pocketagents.ui.theme.PaAskTokens
import com.pocketagents.ui.theme.PaDefaultAccent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.lang.reflect.Type
import java.util.LinkedHashMap
import java.util.Map

class AccentSchemesTest {

    companion object {
        // Use TypeToken for proper generic type handling in Kotlin 2.0
        @JvmStatic
        val JSON_SCHEMES_TYPE: Type = object : TypeToken<LinkedHashMap<String, LinkedHashMap<String, Any>>>() {}.type
    }

    @Test
    fun `all six accents are present with both modes`() {
        assertEquals(setOf("spruce", "ocean", "moss", "rose", "iris", "slate"), PaAccentSchemes.keys)
    }

    @Test
    fun `default accent is spruce with the documented seed`() {
        val spruce = PaAccentSchemes.getValue(PaDefaultAccent)
        assertEquals(0xFF2E6B5B.toInt(), spruce.seed.toArgb())
    }

    @Test
    fun `spruce dark primary and ask tokens match the prototype`() {
        val spruce = PaAccentSchemes.getValue("spruce")
        assertEquals(0xFF86D6BE.toInt(), spruce.dark.primary.toArgb())
        assertEquals(0xFF0F6B58.toInt(), spruce.light.primary.toArgb())
        assertEquals(0xFFFFBA46.toInt(), spruce.askDark.ask.toArgb())
        assertEquals(0xFF805600.toInt(), spruce.askLight.ask.toArgb())
    }

    @Test
    fun `accent seeds are unique`() {
        val seeds = PaAccentSchemes.values.map { it.seed.toArgb() }
        assertEquals(seeds.size, seeds.toSet().size)
    }

    @Test
    fun `all roles match generated color schemes json for every accent and mode`() {
        val jsonFile = File("../../design/color-schemes.json")
        assertNotNull("design/color-schemes.json not found", jsonFile.exists())

        val jsonContent = jsonFile.readText()
        val gson = Gson()
        // Parse with explicit TypeToken for proper generic types
        @Suppress("UNCHECKED_CAST")
        val jsonSchemes: Map<String, Map<String, Any>> = gson.fromJson(jsonContent, JSON_SCHEMES_TYPE) as Map<String, Map<String, Any>>

        val expectedAccents = listOf("spruce", "ocean", "moss", "rose", "iris", "slate")
        val expectedModes = listOf("light", "dark")

        for (accentName in expectedAccents) {
            val scheme = PaAccentSchemes.getValue(accentName)
            val jsonAccentObj = jsonSchemes[accentName]
            if (jsonAccentObj == null) fail("Accent $accentName not in JSON")
            val jsonAccent: Map<String, Any> = jsonAccentObj as Map<String, Any>

            // Test seed
            val jsonSeedObj = jsonAccent["seed"]
            if (jsonSeedObj == null) fail("Seed missing for $accentName")
            val jsonSeed: String = jsonSeedObj as String
            assertEquals("Seed mismatch for $accentName", parseColor(jsonSeed), scheme.seed.toArgb())

            for (mode in expectedModes) {
                val jsonModeObj = jsonAccent[mode]
                if (jsonModeObj == null) fail("Mode $mode missing for $accentName")
                val jsonMode: Map<String, Any> = jsonModeObj as Map<String, Any>
                val kotlinColorScheme = if (mode == "light") scheme.light else scheme.dark
                val kotlinAskTokens = if (mode == "light") scheme.askLight else scheme.askDark

                // Test ColorScheme roles
                val colorSchemeRoles = listOf(
                    "primary" to kotlinColorScheme.primary,
                    "on-primary" to kotlinColorScheme.onPrimary,
                    "primary-container" to kotlinColorScheme.primaryContainer,
                    "on-primary-container" to kotlinColorScheme.onPrimaryContainer,
                    "secondary" to kotlinColorScheme.secondary,
                    "on-secondary" to kotlinColorScheme.onSecondary,
                    "secondary-container" to kotlinColorScheme.secondaryContainer,
                    "on-secondary-container" to kotlinColorScheme.onSecondaryContainer,
                    "tertiary" to kotlinColorScheme.tertiary,
                    "on-tertiary" to kotlinColorScheme.onTertiary,
                    "tertiary-container" to kotlinColorScheme.tertiaryContainer,
                    "on-tertiary-container" to kotlinColorScheme.onTertiaryContainer,
                    "error" to kotlinColorScheme.error,
                    "on-error" to kotlinColorScheme.onError,
                    "error-container" to kotlinColorScheme.errorContainer,
                    "on-error-container" to kotlinColorScheme.onErrorContainer,
                    "surface" to kotlinColorScheme.surface,
                    "on-surface" to kotlinColorScheme.onSurface,
                    "on-surface-variant" to kotlinColorScheme.onSurfaceVariant,
                    "surface-container-lowest" to kotlinColorScheme.surfaceContainerLowest,
                    "surface-container-low" to kotlinColorScheme.surfaceContainerLow,
                    "surface-container" to kotlinColorScheme.surfaceContainer,
                    "surface-container-high" to kotlinColorScheme.surfaceContainerHigh,
                    "surface-container-highest" to kotlinColorScheme.surfaceContainerHighest,
                    "surface-dim" to kotlinColorScheme.surfaceDim,
                    "surface-bright" to kotlinColorScheme.surfaceBright,
                    "outline" to kotlinColorScheme.outline,
                    "outline-variant" to kotlinColorScheme.outlineVariant,
                    "inverse-surface" to kotlinColorScheme.inverseSurface,
                    "inverse-on-surface" to kotlinColorScheme.inverseOnSurface,
                    "inverse-primary" to kotlinColorScheme.inversePrimary
                )

                for ((jsonKey, kotlinColor) in colorSchemeRoles) {
                    val jsonColorObj = jsonMode[jsonKey]
                    if (jsonColorObj == null) fail("Role $jsonKey missing for $accentName $mode")
                    val jsonColor: String = jsonColorObj as String
                    assertEquals("Mismatch: $accentName $mode $jsonKey", parseColor(jsonColor), kotlinColor.toArgb())
                }

                // Test PaAskTokens roles
                val askRoles = listOf(
                    "ask" to kotlinAskTokens.ask,
                    "on-ask" to kotlinAskTokens.onAsk,
                    "ask-container" to kotlinAskTokens.askContainer,
                    "on-ask-container" to kotlinAskTokens.onAskContainer
                )

                for ((jsonKey, kotlinColor) in askRoles) {
                    val jsonColorObj = jsonMode[jsonKey]
                    if (jsonColorObj == null) fail("Role $jsonKey missing for $accentName $mode")
                    val jsonColor: String = jsonColorObj as String
                    assertEquals("Mismatch: $accentName $mode $jsonKey", parseColor(jsonColor), kotlinColor.toArgb())
                }
            }
        }
    }

    private fun parseColor(hex: String): Int {
        val clean = if (hex.startsWith("#")) hex.substring(1) else hex
        // JSON has 6-digit RGB, but Color expects 8-digit ARGB. Add alpha=FF.
        val argbHex = if (clean.length == 6) "FF$clean" else clean
        return Color(argbHex.toLong(16)).toArgb()
    }
}