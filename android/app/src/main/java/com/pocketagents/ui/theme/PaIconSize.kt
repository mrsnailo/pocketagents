package com.pocketagents.ui.theme

import androidx.compose.ui.unit.dp

/**
 * Icon sizes, one per context (prototype `.ms` rules). All icons are Material Symbols
 * Rounded, weight 400, from `res/drawable/ms_*.xml`; `_fill` variants mark a selected state.
 * Icon-only controls stay at least 48 dp to touch, whatever the glyph size.
 */
object PaIconSize {
    /** App bars, icon buttons, list leads, navigation. */
    val Standard = 24.dp
    /** Inside buttons and trailing chevrons. */
    val Button = 20.dp
    /** Chips, card heads, activity and check lines, segmented buttons. */
    val Inline = 18.dp
    /** Small markers beside label text (pinned, branch, summary divider). */
    val Meta = 16.dp
    /** Empty states and file tiles. */
    val Hero = 32.dp
    /** Large placeholders. */
    val Display = 48.dp
}
