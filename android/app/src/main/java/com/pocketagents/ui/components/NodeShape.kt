package com.pocketagents.ui.components

import android.provider.Settings
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.graphics.shapes.Morph
import androidx.graphics.shapes.RoundedPolygon
import com.pocketagents.supervisor.LifecycleState

enum class NodeShapeId { CIRCLE, COOKIE, SUNNY, CLOVER, SCALLOP }

enum class NodeFill { PRIMARY, SECONDARY_CONTAINER, TERTIARY_CONTAINER }

data class NodeShapeSpec(val id: NodeShapeId, val fill: NodeFill, val label: String)

fun nodeShapeForState(state: LifecycleState): NodeShapeSpec = when (state) {
    LifecycleState.ASLEEP -> NodeShapeSpec(NodeShapeId.CIRCLE, NodeFill.SECONDARY_CONTAINER, "Asleep")
    LifecycleState.WAKING -> NodeShapeSpec(NodeShapeId.COOKIE, NodeFill.PRIMARY, "Waking up")
    LifecycleState.ACTIVE -> NodeShapeSpec(NodeShapeId.SUNNY, NodeFill.PRIMARY, "Working")
    LifecycleState.IDLE -> NodeShapeSpec(NodeShapeId.CLOVER, NodeFill.TERTIARY_CONTAINER, "Idle")
    LifecycleState.SLEEPING -> NodeShapeSpec(NodeShapeId.SCALLOP, NodeFill.SECONDARY_CONTAINER, "Going to sleep")
    LifecycleState.WAITING_APPROVAL -> NodeShapeSpec(NodeShapeId.SUNNY, NodeFill.PRIMARY, "Working")
}

internal fun rotationTurnMillis(state: LifecycleState, reducedMotion: Boolean): Long? {
    if (reducedMotion) return null
    return when (state) {
        LifecycleState.WAKING -> 2400L
        LifecycleState.ACTIVE, LifecycleState.WAITING_APPROVAL -> 14000L
        else -> null
    }
}

private const val NODE_POLYGON_VERTICES = 96

private fun shapeParameters(id: NodeShapeId): Pair<Int, Float> = when (id) {
    NodeShapeId.CIRCLE -> 0 to 0.0f
    NodeShapeId.COOKIE -> 9 to 0.07f
    NodeShapeId.SUNNY -> 8 to 0.11f
    NodeShapeId.CLOVER -> 4 to 0.16f
    NodeShapeId.SCALLOP -> 6 to 0.035f
}

internal fun roundedPolygonFor(id: NodeShapeId): RoundedPolygon {
    val (k, amp) = shapeParameters(id)
    val vertices = FloatArray(NODE_POLYGON_VERTICES * 2)
    for (i in 0 until NODE_POLYGON_VERTICES) {
        val t = i.toFloat() / NODE_POLYGON_VERTICES * 2f * Math.PI.toFloat()
        val r = 1f - amp + amp * kotlin.math.cos(k * t)
        vertices[i * 2] = r * kotlin.math.cos(t)
        vertices[i * 2 + 1] = r * kotlin.math.sin(t)
    }
    return RoundedPolygon(vertices)
}

fun nodeMorphFor(from: LifecycleState, to: LifecycleState): Morph =
    Morph(roundedPolygonFor(nodeShapeForState(from).id), roundedPolygonFor(nodeShapeForState(to).id))

@Composable
fun isReducedMotion(): Boolean {
    val context = LocalContext.current
    return remember {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }
}

@Composable
fun NodeShape(
    state: LifecycleState,
    size: Dp = 64.dp,
    modifier: Modifier = Modifier,
    fromState: LifecycleState? = null,
    progress: Float? = null,
    reducedMotion: Boolean? = null,
) {
    val spec = nodeShapeForState(state)
    val reduced = reducedMotion ?: isReducedMotion()
    val fill = when (spec.fill) {
        NodeFill.PRIMARY -> MaterialTheme.colorScheme.primary
        NodeFill.SECONDARY_CONTAINER -> MaterialTheme.colorScheme.secondaryContainer
        NodeFill.TERTIARY_CONTAINER -> MaterialTheme.colorScheme.tertiaryContainer
    }
    var previousState by remember { mutableStateOf(fromState ?: state) }
    var morphProgress by remember { mutableFloatStateOf(1f) }
    LaunchedEffect(state) {
        if (fromState != null && progress != null) {
            previousState = fromState
            morphProgress = progress
            return@LaunchedEffect
        }
        if (previousState == state) return@LaunchedEffect
        if (reduced) {
            previousState = state
            morphProgress = 1f
            return@LaunchedEffect
        }
        val from = previousState
        val animatable = Animatable(0f)
        animatable.animateTo(1f, spring(dampingRatio = 0.6f, stiffness = 200f)) {
            previousState = from
            morphProgress = value
        }
        previousState = state
        morphProgress = 1f
    }
    val morph = remember(previousState, state) { if (previousState == state) {
        val polygon = roundedPolygonFor(spec.id)
        Morph(polygon, polygon)
    } else {
        nodeMorphFor(previousState, state)
    } }
    val turnMillis = rotationTurnMillis(state, reduced)
    val rotation = if (turnMillis != null) {
        val infiniteTransition = rememberInfiniteTransition(label = "nodeShapeRotation")
        val animatedRotation = infiniteTransition.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(
                animation = tween<Float>(durationMillis = turnMillis.toInt(), easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "nodeShapeRotation",
        )
        val readRotation: () -> Float = { animatedRotation.value }
        readRotation
    } else {
        { 0f }
    }
    val breathing = if (state == LifecycleState.WAKING && !reduced) {
        val infiniteTransition = rememberInfiniteTransition(label = "nodeShapeBreathing")
        val animatedScale = infiniteTransition.animateFloat(
            initialValue = 0.98f,
            targetValue = 1.02f,
            animationSpec = infiniteRepeatable(
                animation = tween<Float>(durationMillis = 1200),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "nodeShapeBreathing",
        )
        val readScale: () -> Float = { animatedScale.value }
        readScale
    } else {
        { 1f }
    }
    Box(
        modifier = modifier
            .size(size)
            // Decorative: the status word beside the shape (Ready / Working / Paused) is what is
            // announced; the lifecycle behind it is not the owner's concern (R5).
            .clearAndSetSemantics {},
    ) {
        Canvas(
            modifier = Modifier
                .size(size)
                .graphicsLayer {
                    rotationZ = rotation()
                    scaleX = breathing()
                    scaleY = breathing()
                },
        ) {
            val path = Path()
            val centerX = size.toPx() / 2f
            val centerY = size.toPx() / 2f
            val halfSize = size.toPx() / 2f
            morph.forEachCubic(morphProgress) { cubic ->
                if (path.isEmpty) {
                    path.moveTo(centerX + cubic.anchor0X * halfSize, centerY + cubic.anchor0Y * halfSize)
                }
                path.cubicTo(
                    centerX + cubic.control0X * halfSize,
                    centerY + cubic.control0Y * halfSize,
                    centerX + cubic.control1X * halfSize,
                    centerY + cubic.control1Y * halfSize,
                    centerX + cubic.anchor1X * halfSize,
                    centerY + cubic.anchor1Y * halfSize,
                )
            }
            path.close()
            drawPath(path = path, color = fill)
        }
    }
}
