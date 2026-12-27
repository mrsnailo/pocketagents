package com.pocketagents.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

/** What the app-wide connection banner shows. */
enum class ConnectionBannerKind { HIDDEN, RECONNECTING, UNREACHABLE }

/**
 * Decides when the runtime bridge is *unexpectedly* unreachable.
 *
 * Inputs come from one place: the supervisor lifecycle (`supervisor_state`) says
 * whether the runtime should be up, and the chat bridge connection says whether it
 * is. The runtime legitimately sleeps (ASLEEP/SLEEPING) and boots (WAKING); those
 * are never errors, so the banner stays hidden. Only when the runtime should be up
 * (ACTIVE/IDLE) and the bridge has been down for longer than [graceMs] does it show
 * "Reconnecting"; after [unreachableAfterFailures] failed attempts or
 * [unreachableAfterMs] it escalates to "Can't reach". Any reconnect hides it.
 *
 * Pure and clock-injected so it is JVM-testable.
 */
class ConnectionBannerTracker(
    private val graceMs: Long = GRACE_MS,
    private val unreachableAfterMs: Long = UNREACHABLE_AFTER_MS,
    private val unreachableAfterFailures: Int = UNREACHABLE_AFTER_FAILURES,
) {
    private var downSince: Long? = null
    private var failuresAtDown = 0

    /** True while a disconnect is being timed, i.e. the result may change with time alone. */
    val isTiming: Boolean get() = downSince != null

    fun update(nowMs: Long, supervisorState: String?, bridgeConnected: Boolean, connectFailures: Int): ConnectionBannerKind {
        if (bridgeConnected || !runtimeExpectedUp(supervisorState)) {
            downSince = null
            return ConnectionBannerKind.HIDDEN
        }
        val since = downSince ?: nowMs.also {
            downSince = it
            failuresAtDown = connectFailures
        }
        val elapsed = nowMs - since
        if (elapsed < graceMs) return ConnectionBannerKind.HIDDEN
        val failures = connectFailures - failuresAtDown
        return if (elapsed >= unreachableAfterMs || failures >= unreachableAfterFailures) {
            ConnectionBannerKind.UNREACHABLE
        } else {
            ConnectionBannerKind.RECONNECTING
        }
    }

    /** Owner pressed Retry: give the fresh attempt a full window before escalating again. */
    fun restart(nowMs: Long, connectFailures: Int) {
        if (downSince != null) {
            downSince = nowMs - graceMs
            failuresAtDown = connectFailures
        }
    }

    companion object {
        const val GRACE_MS = 1_500L
        const val UNREACHABLE_AFTER_MS = 10_000L
        const val UNREACHABLE_AFTER_FAILURES = 3

        /** Supervisor states in which the runtime process should be serving the bridge. */
        fun runtimeExpectedUp(state: String?): Boolean = state == "ACTIVE" || state == "IDLE"
    }
}

/** Banner copy, kept separate from layout so it is testable and consistent. */
data class ConnectionBannerCopy(val message: String, val showDetails: Boolean)

fun connectionBannerCopy(kind: ConnectionBannerKind): ConnectionBannerCopy? = when (kind) {
    ConnectionBannerKind.HIDDEN -> null
    ConnectionBannerKind.RECONNECTING -> ConnectionBannerCopy("Reconnecting to your agents…", showDetails = false)
    ConnectionBannerKind.UNREACHABLE -> ConnectionBannerCopy("Can't reach your agents", showDetails = true)
}

/**
 * Slim app-wide banner shown under the status bar while the runtime bridge is
 * unexpectedly disconnected. Announces changes politely to accessibility services
 * and skips its expand/collapse animation when the system disables animations.
 */
@Composable
fun ConnectionBanner(
    kind: ConnectionBannerKind,
    onRetry: () -> Unit,
    detailsText: String,
    onOpenNode: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val reduced = isReducedMotion()
    // Keep the last visible copy while the banner animates out.
    var lastCopy by remember { mutableStateOf(connectionBannerCopy(ConnectionBannerKind.RECONNECTING)!!) }
    var showDetails by remember { mutableStateOf(false) }
    LaunchedEffect(kind) {
        val copy = connectionBannerCopy(kind)
        if (copy != null) lastCopy = copy else showDetails = false
    }
    val duration = if (reduced) 0 else 200
    AnimatedVisibility(
        visible = kind != ConnectionBannerKind.HIDDEN,
        enter = expandVertically(tween(duration)) + fadeIn(tween(duration)),
        exit = shrinkVertically(tween(duration)) + fadeOut(tween(duration)),
        modifier = modifier,
    ) {
        val unreachable = kind == ConnectionBannerKind.UNREACHABLE
        val container = if (unreachable) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.surfaceContainerHighest
        val content = if (unreachable) MaterialTheme.colorScheme.onErrorContainer else MaterialTheme.colorScheme.onSurface
        Surface(color = container, contentColor = content, modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .padding(start = 16.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = connectionBannerCopy(kind)?.message ?: lastCopy.message,
                    style = MaterialTheme.typography.bodyMedium,
                    color = content,
                    modifier = Modifier
                        .weight(1f)
                        .padding(vertical = 8.dp)
                        .semantics { liveRegion = LiveRegionMode.Polite },
                )
                if ((connectionBannerCopy(kind) ?: lastCopy).showDetails) {
                    TextButton(onClick = { showDetails = true }, modifier = Modifier.heightIn(min = 48.dp)) {
                        Text("Details", color = content)
                    }
                }
                TextButton(onClick = onRetry, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text("Retry", color = content)
                }
            }
        }
    }
    if (showDetails) {
        AlertDialog(
            onDismissRequest = { showDetails = false },
            title = { Text("Can't reach your agents") },
            text = { Text(detailsText) },
            confirmButton = {
                TextButton(onClick = { showDetails = false; onRetry() }) { Text("Retry") }
            },
            dismissButton = {
                TextButton(onClick = { showDetails = false; onOpenNode() }) { Text("Open status") }
            },
        )
    }
}
