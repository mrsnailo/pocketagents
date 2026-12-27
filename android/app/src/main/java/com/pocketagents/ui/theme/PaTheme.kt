package com.pocketagents.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember

@Composable
fun PaTheme(
    accentId: String = PaDefaultAccent,
    mode: ThemeMode = ThemeMode.SYSTEM,
    typography: Typography = PaType,
    content: @Composable () -> Unit,
) {
    val accent = PaAccentSchemes[accentId] ?: PaAccentSchemes.getValue(PaDefaultAccent)
    val dark = when (mode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.DARK -> true
        ThemeMode.LIGHT -> false
    }
    val generatedScheme = if (dark) accent.dark else accent.light
    // background/onBackground are deprecated aliases omitted by the generated
    // M3 roles. Keep remaining page callers on the selected surface palette.
    val scheme = remember(generatedScheme) {
        generatedScheme.copy(background = generatedScheme.surface, onBackground = generatedScheme.onSurface)
    }
    val extended = accent.askDark.takeIf { dark } ?: accent.askLight
    CompositionLocalProvider(
        LocalPaColors provides PaColors(
            ask = extended.ask,
            onAsk = extended.onAsk,
            askContainer = extended.askContainer,
            onAskContainer = extended.onAskContainer,
        ),
    ) {
        MaterialTheme(
            colorScheme = scheme,
            typography = typography,
            shapes = PaShapes,
            content = content,
        )
    }
}
