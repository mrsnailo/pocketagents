package com.pocketagents.ui

import androidx.compose.animation.core.animateFloat
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.R
import kotlinx.coroutines.launch
import androidx.lifecycle.viewModelScope
import androidx.compose.runtime.rememberCoroutineScope

/**
 * Browser screen - pushed full-screen destination from Chat.
 * Shows live view of the agent-driven WebView with a control strip.
 */
@Composable
fun BrowserScreen(
    viewModel: BrowserViewModel,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val uiState = remember { mutableStateOf(viewModel.uiState) }
    val scope = rememberCoroutineScope()

    // Observe ViewModel state changes
    LaunchedEffect(viewModel) {
        viewModel.observeState { state ->
            uiState.value = state
        }
    }

    val context = LocalContext.current

    Scaffold(
        modifier = modifier.fillMaxSize(),
        topBar = {
            BrowserControlStrip(
                mode = uiState.value.mode,
                reason = uiState.value.reason,
                ownerNote = uiState.value.ownerNote,
                onTakeOver = { scope.launch { viewModel.onTakeOver() } },
                onHandBack = { note -> scope.launch { viewModel.onHandBack(note) } },
                onStop = { scope.launch { viewModel.onStop() } },
                onBack = onBack,
            )
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            BrowserLiveView(
                mode = uiState.value.mode,
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

/**
 * Top control strip showing mode LED, domain, and action buttons.
 */
@Composable
fun BrowserControlStrip(
    mode: BrowserMode,
    reason: String,
    ownerNote: String,
    onTakeOver: () -> Unit,
    onHandBack: (String?) -> Unit,
    onStop: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val modeColor = when (mode) {
        BrowserMode.AGENT -> MaterialTheme.colorScheme.primary
        BrowserMode.HUMAN -> MaterialTheme.colorScheme.tertiary
        BrowserMode.PAUSED -> MaterialTheme.colorScheme.errorContainer
        BrowserMode.CLOSED -> MaterialTheme.colorScheme.outline
    }

    val modeText = when (mode) {
        BrowserMode.AGENT -> "AGENT"
        BrowserMode.HUMAN -> "YOU"
        BrowserMode.PAUSED -> "PAUSED"
        BrowserMode.CLOSED -> "CLOSED"
    }

    // Pulse animation for AGENT mode
    val infiniteTransition = rememberInfiniteTransition(label = "pulse")
    val pulseAlpha by infiniteTransition.animateFloat(
        initialValue = 0.4f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(800), RepeatMode.Reverse),
        label = "pulseAlpha"
    )

    Surface(
        modifier = modifier
            .fillMaxWidth()
            .height(56.dp)
            .padding(horizontal = 12.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
    ) {
        Row(
            modifier = Modifier.fillMaxSize(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Back button
            IconButton(
                onClick = onBack,
                modifier = Modifier.size(48.dp),
            ) {
                Icon(
                    painter = painterResource(R.drawable.ms_arrow_back),
                    contentDescription = "Back",
                    tint = MaterialTheme.colorScheme.onSurface,
                )
            }

            // Mode LED + word
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                // LED dot
                LedIndicator(
                    mode = mode,
                    pulseAlpha = pulseAlpha,
                )

                Text(
                    text = modeText,
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                    color = modeColor,
                )
            }

            // Action buttons based on mode
            when (mode) {
                BrowserMode.AGENT -> {
                    Button(
                        onClick = onTakeOver,
                        modifier = Modifier.height(36.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.primaryContainer,
                            contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
                        ),
                    ) {
                        Text("Take over", style = MaterialTheme.typography.labelLarge)
                    }
                }
                BrowserMode.PAUSED, BrowserMode.HUMAN -> {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Button(
                            onClick = { onHandBack(null) },
                            modifier = Modifier.height(36.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = MaterialTheme.colorScheme.primary,
                                contentColor = MaterialTheme.colorScheme.onPrimary,
                            ),
                        ) {
                            Text("Hand back", style = MaterialTheme.typography.labelLarge)
                        }

                        Button(
                            onClick = onStop,
                            modifier = Modifier.height(36.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = MaterialTheme.colorScheme.errorContainer,
                                contentColor = MaterialTheme.colorScheme.onErrorContainer,
                            ),
                        ) {
                            Text("Stop", style = MaterialTheme.typography.labelLarge)
                        }
                    }
                }
                BrowserMode.CLOSED -> {
                    Text("Browser closed", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
fun LedIndicator(
    mode: BrowserMode,
    pulseAlpha: Float,
) {
    // Capture colors in Composable context
    val agentColor = MaterialTheme.colorScheme.primary.copy(alpha = pulseAlpha)
    val humanColor = MaterialTheme.colorScheme.tertiary
    val pausedColor = MaterialTheme.colorScheme.error
    val closedColor = MaterialTheme.colorScheme.outline

    Box(
        modifier = Modifier.size(12.dp),
    ) {
        androidx.compose.foundation.Canvas(
            modifier = Modifier.size(12.dp),
            onDraw = {
                val color = when (mode) {
                    BrowserMode.AGENT -> agentColor
                    BrowserMode.HUMAN -> humanColor
                    BrowserMode.PAUSED -> pausedColor
                    BrowserMode.CLOSED -> closedColor
                }
                drawCircle(
                    color = color,
                    radius = 6.dp.toPx(),
                    style = Stroke(width = 2.dp.toPx()),
                )
                if (mode == BrowserMode.AGENT || mode == BrowserMode.HUMAN) {
                    drawCircle(
                        color = color,
                        radius = 4.dp.toPx(),
                    )
                }
            },
        )
    }
}

/**
 * Live view of the WebView content.
 * In AGENT mode: shows page with touch blocked, acted element highlighted.
 * In HUMAN mode: full touch/IME enabled.
 * In PAUSED: shows last snapshot with "Waiting for you" overlay.
 */
@Composable
fun BrowserLiveView(
    mode: BrowserMode,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.surface),
        contentAlignment = androidx.compose.ui.Alignment.Center,
    ) {
        when (mode) {
            BrowserMode.AGENT -> {
                BrowserPlaceholder(
                    icon = R.drawable.ms_monitor_heart,
                    title = "Agent is browsing…",
                    subtitle = "Touch to take over",
                    iconTint = MaterialTheme.colorScheme.onSurfaceVariant,
                    titleColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    subtitleColor = MaterialTheme.colorScheme.outline,
                )
                // Touch blocker overlay - transparent, blocks touches
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color.Transparent)
                        .clickable(onClickLabel = "Take over") { /* Block touches in AGENT mode */ },
                )
            }
            BrowserMode.HUMAN -> {
                BrowserPlaceholder(
                    icon = R.drawable.ms_smartphone,
                    title = "You're in control",
                    subtitle = "Tap 'Hand back' when done",
                    iconTint = MaterialTheme.colorScheme.tertiary,
                    titleColor = MaterialTheme.colorScheme.tertiary,
                    subtitleColor = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            BrowserMode.PAUSED -> {
                BrowserPlaceholder(
                    icon = R.drawable.ms_progress_activity,
                    title = "Waiting for you",
                    subtitle = "The agent needs you to complete this step",
                    iconTint = MaterialTheme.colorScheme.error,
                    titleColor = MaterialTheme.colorScheme.error,
                    subtitleColor = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            BrowserMode.CLOSED -> {
                BrowserPlaceholder(
                    icon = R.drawable.ms_close,
                    title = "Browser closed",
                    subtitle = "",
                    iconTint = MaterialTheme.colorScheme.outline,
                    titleColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    subtitleColor = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
fun BrowserPlaceholder(
    @androidx.annotation.DrawableRes icon: Int,
    title: String,
    subtitle: String,
    iconTint: Color,
    titleColor: Color,
    subtitleColor: Color,
) {
    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(
            painter = painterResource(icon),
            contentDescription = null,
            tint = iconTint,
            modifier = Modifier.size(PaIconSize.Display),
        )
        if (title.isNotBlank()) {
            androidx.compose.foundation.layout.Spacer(modifier = Modifier.padding(all = 16.dp))
            Text(
                text = title,
                style = MaterialTheme.typography.headlineSmall,
                color = titleColor,
            )
        }
        if (subtitle.isNotBlank()) {
            androidx.compose.foundation.layout.Spacer(modifier = Modifier.padding(all = 8.dp))
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodyMedium,
                color = subtitleColor,
            )
        }
    }
}