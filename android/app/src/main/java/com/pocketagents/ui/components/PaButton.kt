package com.pocketagents.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.pocketagents.ui.theme.LocalPaColors

enum class PaButtonKind { FILLED, TONAL, OUTLINED, TEXT, DANGER, DANGER_OUTLINED, ASK }

@Composable
fun paButtonShape(pressed: Boolean): Shape {
    val press by animateFloatAsState(
        targetValue = if (pressed) 1f else 0f,
        animationSpec = spring(dampingRatio = 0.6f, stiffness = 300f),
        label = "buttonPressMorph",
    )
    val radius = paButtonRadius(press)
    return RoundedCornerShape(topStart = radius, topEnd = radius, bottomEnd = radius, bottomStart = radius)
}

/**
 * Corner radius for the press morph. The under-damped spring overshoots past 1,
 * and 9999 * (1 - press) then goes hugely negative (e.g. -240 dp at press 1.025),
 * which BorderModifierNode rejects with "Corner size in Px can't be negative".
 * Clamp the progress and the result so the corner never drops below 12 dp / 0.
 */
internal fun paButtonRadius(press: Float): Dp {
    val p = press.coerceIn(0f, 1f)
    return (9999f * (1f - p) + 12f * p).coerceAtLeast(0f).dp
}

@Composable
fun PaButton(
    label: String,
    onClick: () -> Unit,
    kind: PaButtonKind = PaButtonKind.FILLED,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    height: Dp = 40.dp,
    leadingIcon: (@Composable () -> Unit)? = null,
) {
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val shape = paButtonShape(pressed)
    val buttonModifier = modifier.heightIn(min = height)
    val content: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit = {
        leadingIcon?.invoke()
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge,
            textAlign = TextAlign.Center,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
    when (kind) {
        PaButtonKind.FILLED -> Button(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            shape = shape,
            interactionSource = interactionSource,
            contentPadding = PaddingValues(horizontal = 24.dp),
            content = content,
        )
        PaButtonKind.TONAL -> FilledTonalButton(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            shape = shape,
            interactionSource = interactionSource,
            contentPadding = PaddingValues(horizontal = 24.dp),
            content = content,
        )
        PaButtonKind.OUTLINED -> OutlinedButton(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            shape = shape,
            interactionSource = interactionSource,
            contentPadding = PaddingValues(horizontal = 24.dp),
            content = content,
        )
        PaButtonKind.TEXT -> TextButton(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            shape = shape,
            interactionSource = interactionSource,
            contentPadding = PaddingValues(horizontal = 12.dp),
            content = content,
        )
        PaButtonKind.DANGER -> Button(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            shape = shape,
            interactionSource = interactionSource,
            colors = ButtonDefaults.buttonColors(
                containerColor = MaterialTheme.colorScheme.error,
                contentColor = MaterialTheme.colorScheme.onError,
            ),
            contentPadding = PaddingValues(horizontal = 24.dp),
            content = content,
        )
        PaButtonKind.DANGER_OUTLINED -> OutlinedButton(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            shape = shape,
            interactionSource = interactionSource,
            colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.error),
            contentPadding = PaddingValues(horizontal = 24.dp),
            content = content,
        )
        PaButtonKind.ASK -> Button(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            shape = shape,
            interactionSource = interactionSource,
            colors = ButtonDefaults.buttonColors(
                containerColor = LocalPaColors.current.ask,
                contentColor = LocalPaColors.current.onAsk,
            ),
            contentPadding = PaddingValues(horizontal = 24.dp),
            content = content,
        )
    }
}
