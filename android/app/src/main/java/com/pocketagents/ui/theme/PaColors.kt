package com.pocketagents.ui.theme

import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

data class PaColors(
    val ask: Color,
    val onAsk: Color,
    val askContainer: Color,
    val onAskContainer: Color,
)

val LocalPaColors = staticCompositionLocalOf {
    // PaTheme always provides LocalPaColors via CompositionLocalProvider; this default
    // is only a fallback if LocalPaColors.current is accessed outside of PaTheme.
    val spruce = PaAccentSchemes.getValue(PaDefaultAccent)
    PaColors(
        ask = spruce.askLight.ask,
        onAsk = spruce.askLight.onAsk,
        askContainer = spruce.askLight.askContainer,
        onAskContainer = spruce.askLight.onAskContainer,
    )
}