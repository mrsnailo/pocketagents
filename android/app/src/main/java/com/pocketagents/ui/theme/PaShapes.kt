package com.pocketagents.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

val PaShapes = Shapes(
    extraSmall = RoundedCornerShape(4.dp),
    small = RoundedCornerShape(8.dp),
    medium = RoundedCornerShape(12.dp),
    large = RoundedCornerShape(16.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

val PaFull = RoundedCornerShape(9999.dp)

data class PaGroupedRadii(
    val topStart: Dp,
    val topEnd: Dp,
    val bottomStart: Dp,
    val bottomEnd: Dp,
)

/**
 * M3 expressive grouped list radii:
 * - count 1: single item, all corners 20dp
 * - count 2: first 20/20/4/4, last 4/4/20/20
 * - count 3: first 20/20/4/4, middle 4/4/4/4, last 4/4/20/20
 * - count 5: first 20/20/4/4, three middle 4/4/4/4, last 4/4/20/20
 * Inner corners are 4dp to allow 2px gap between items.
 */
fun groupItemRadii(index: Int, count: Int): PaGroupedRadii {
    return when {
        count == 1 -> PaGroupedRadii(20.dp, 20.dp, 20.dp, 20.dp)
        index == 0 -> PaGroupedRadii(20.dp, 20.dp, 4.dp, 4.dp)
        index == count - 1 -> PaGroupedRadii(4.dp, 4.dp, 20.dp, 20.dp)
        else -> PaGroupedRadii(4.dp, 4.dp, 4.dp, 4.dp)
    }
}

fun groupItemShape(index: Int, count: Int): RoundedCornerShape {
    val r = groupItemRadii(index, count)
    return RoundedCornerShape(
        topStart = r.topStart,
        topEnd = r.topEnd,
        bottomStart = r.bottomStart,
        bottomEnd = r.bottomEnd,
    )
}

/**
 * Card shape: 20-28dp based on elevation/context.
 * Default card uses 20dp.
 */
val PaCardShape = RoundedCornerShape(20.dp)

/**
 * Sheet shape: 28dp top corners only.
 */
val PaSheetShape = RoundedCornerShape(
    topStart = 28.dp,
    topEnd = 28.dp,
    bottomStart = 0.dp,
    bottomEnd = 0.dp,
)

/**
 * FAB shape: 16dp default, morphs to 28dp on press.
 */
val PaFabShape = RoundedCornerShape(16.dp)
val PaFabShapePressed = RoundedCornerShape(28.dp)

/**
 * Avatar shape: 12-20dp rounded square.
 */
val PaAvatarShapeSmall = RoundedCornerShape(12.dp)
val PaAvatarShapeMedium = RoundedCornerShape(16.dp)
val PaAvatarShapeLarge = RoundedCornerShape(20.dp)

/**
 * Pill shape for buttons, search, composer.
 * Buttons squeeze to 12dp while pressed.
 */
val PaPillShape = RoundedCornerShape(9999.dp)
val PaPillShapePressed = RoundedCornerShape(12.dp)