package com.pocketagents.ui.components

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.sin

@Composable
fun WavyProgress(
    modifier: Modifier = Modifier,
    height: Dp = 4.dp,
    reducedMotion: Boolean? = null,
    phase: Float? = null,
) {
    val waveColor = MaterialTheme.colorScheme.primary
    val reduced = reducedMotion ?: isReducedMotion()
    val animatedPhase = if (!reduced) {
        val infiniteTransition = rememberInfiniteTransition(label = "wavyProgress")
        val animated by infiniteTransition.animateFloat(
            initialValue = 0f,
            targetValue = 2f * PI.toFloat(),
            animationSpec = infiniteRepeatable(
                animation = tween<Float>(durationMillis = 1600, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "wavyProgressPhase",
        )
        animated
    } else {
        0f
    }
    val effectivePhase = phase ?: animatedPhase
    Canvas(modifier = modifier.fillMaxWidth().height(height)) {
        val path = Path()
        val wavelength = size.height * 6f
        val amplitude = size.height * 0.3f
        val steps = (size.width / wavelength).toInt() + 2
        for (i in 0..steps) {
            val x = i * wavelength
            val y = size.height / 2f + amplitude * sin((x / wavelength) * 2f * PI.toFloat() + effectivePhase)
            if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        drawPath(path = path, color = waveColor, style = Stroke(width = height.toPx() * 0.4f, cap = StrokeCap.Round))
    }
}
