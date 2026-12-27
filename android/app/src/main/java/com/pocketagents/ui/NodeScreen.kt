package com.pocketagents.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.pocketagents.R
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.supervisor.LifecycleState
import com.pocketagents.ui.components.NodeShape
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.home.HomePresentation
import com.pocketagents.ui.theme.*
import java.time.Instant
import java.time.ZoneId
import java.util.Locale

data class NodeStep(val label: String, val detail: String = "", val status: String = "pending")

/**
 * Status screen (R5; the route is still called Node). One status, Ready / Working / Paused, and
 * no wake or sleep controls: agents start on their own when a message or a schedule needs them.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NodeScreen(
    snapshot: HealthSnapshot,
    pendingCount: Int,
    onWake: () -> Unit,
    onOpenChat: (String) -> Unit,
    onAsks: () -> Unit,
    onTogglePause: (Boolean) -> Unit,
    onOpenKeySettings: () -> Unit = {},
    lifecycleState: String,
    isPaused: Boolean,
    activeAgentId: String = "",
    onStop: () -> Unit = {},
    onSleep: () -> Unit = {},
    onOpenAgent: () -> Unit = {},
    nextWakeAt: Long? = null,
    spendUsd: Double? = null,
    scheduleLabel: String = "",
    nowMillis: Long = System.currentTimeMillis(),
    lastRunAt: Long? = null,
    wakeTimes: List<Long> = emptyList(),
    steps: List<NodeStep> = emptyList(),
    batteryPercent: Int? = null,
    onOpenUsage: () -> Unit = {},
    onOpenJobs: () -> Unit = {},
    /** Names of agents with a turn running. */
    workingAgents: List<String> = emptyList(),
    onStopAll: () -> Unit = {},
    /** Approvals waiting on the owner: the status is then Needs you, not Working. */
    pendingAsks: Int = 0,
    reducedMotion: Boolean? = null,
    modifier: Modifier = Modifier,
    onBack: () -> Unit = {},
) {
    val lifecycleEnum = remember(lifecycleState) {
        LifecycleState.entries.firstOrNull { it.name == lifecycleState } ?: LifecycleState.ASLEEP
    }
    val status = com.pocketagents.ui.home.AgentStatus.of(isPaused, workingAgents, pendingAsks = pendingAsks)
    val detailLine = com.pocketagents.ui.home.AgentStatus.detail(status, workingAgents, nextWakeAt, nowMillis)
    var showPauseConfirm by rememberSaveable { mutableStateOf(false) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Status", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Normal) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(painterResource(R.drawable.ms_arrow_back), contentDescription = "Back")
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
            )
        },
        containerColor = MaterialTheme.colorScheme.background,
        modifier = modifier,
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(horizontal = 16.dp)
                .verticalScroll(rememberScrollState()),
        ) {
            Spacer(Modifier.height(8.dp))
            Column(
                modifier = Modifier.fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                NodeShape(
                    state = com.pocketagents.ui.home.AgentStatus.shapeState(status, lifecycleEnum),
                    size = 176.dp,
                    reducedMotion = reducedMotion,
                    modifier = Modifier.size(176.dp),
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    text = status.label,
                    style = MaterialTheme.typography.headlineLarge,
                    fontWeight = FontWeight.Medium,
                    color = MaterialTheme.colorScheme.onSurface,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.semantics {
                        contentDescription = "Status: ${status.label}"
                        liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Polite
                    },
                )
                Text(
                    text = detailLine,
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                )
            }

            Spacer(Modifier.height(20.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
            ) {
                when (status) {
                    com.pocketagents.ui.home.AgentStatus.PAUSED -> PaButton(
                        label = "Resume", kind = PaButtonKind.FILLED, onClick = { onTogglePause(false) },
                        modifier = Modifier.weight(1f),
                    )
                    com.pocketagents.ui.home.AgentStatus.WORKING, com.pocketagents.ui.home.AgentStatus.NEEDS_YOU -> {
                        PaButton(label = "Stop all", kind = PaButtonKind.TONAL, onClick = onStopAll, modifier = Modifier.weight(1f))
                        PaButton(label = "Open chat", kind = PaButtonKind.FILLED, onClick = { onOpenChat(activeAgentId) },
                            enabled = activeAgentId.isNotBlank(), modifier = Modifier.weight(1f))
                    }
                    com.pocketagents.ui.home.AgentStatus.READY -> PaButton(
                        label = "Open chat", kind = PaButtonKind.TONAL, onClick = { onOpenChat(activeAgentId) },
                        enabled = activeAgentId.isNotBlank(), modifier = Modifier.weight(1f),
                    )
                }
            }
            Spacer(Modifier.height(16.dp))

            val busy = status == com.pocketagents.ui.home.AgentStatus.WORKING || status == com.pocketagents.ui.home.AgentStatus.NEEDS_YOU
            if (busy && steps.isNotEmpty()) {
                NodeStepsList(steps)
                Spacer(Modifier.height(16.dp))
            } else if (!busy) {
                WakePlan(wakeTimes, nextWakeAt, nowMillis)
                Spacer(Modifier.height(16.dp))
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Spacer(Modifier.height(8.dp))
            Text(
                "This phone",
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(bottom = 4.dp),
            )
            val remote by com.pocketagents.ui.remote.rememberRemoteAccessState()
            val phoneRows = buildList<Pair<String, String?>> {
                add(com.pocketagents.ui.remote.networkExposureRow(remote))
                batteryPercent?.let { add("Battery $it%" to "Scheduled runs wait when the battery is low") }
                if (snapshot.runtimeRssBytes > 0) add("Uses ${HealthScreenState.mb(snapshot.runtimeRssBytes)} of memory" to "Freed when agents are idle")
            }
            PaListGroup {
                phoneRows.forEachIndexed { i, (headline, supporting) ->
                    PaListItem(headline = headline, supporting = supporting, index = i, count = phoneRows.size)
                }
            }
            Spacer(Modifier.height(16.dp))
            PaListGroup {
                PaListItem(
                    headline = "Spending",
                    supporting = spendUsd?.let { "\$${String.format(Locale.US, "%.2f", it)} so far" } ?: "Nothing spent yet",
                    index = 0,
                    count = 2,
                    onClick = onOpenUsage,
                )
                PaListItem(
                    headline = "Jobs",
                    supporting = runsPlannedLine(wakeTimes.size),
                    index = 1,
                    count = 2,
                    onClick = onOpenJobs,
                )
            }
            Spacer(Modifier.height(16.dp))
            if (!isPaused) {
                PaButton(
                    label = "Pause all agents",
                    kind = PaButtonKind.OUTLINED,
                    onClick = { showPauseConfirm = true },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Spacer(Modifier.height(24.dp))
        }
    }

    if (showPauseConfirm) {
        AlertDialog(
            onDismissRequest = { showPauseConfirm = false },
            title = { Text("Pause all agents?") },
            text = { Text("Running tasks finish their current step, then nothing new starts until you resume. Messages you send wait.") },
            confirmButton = {
                TextButton(onClick = {
                    onTogglePause(true)
                    showPauseConfirm = false
                }) {
                    Text("Pause", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { showPauseConfirm = false }) { Text("Cancel") }
            },
        )
    }
}

// ---------------------------------------------------------------------------
// Wake plan bars
// ---------------------------------------------------------------------------

@Composable
private fun WakePlan(wakeTimes: List<Long>, nextWakeAt: Long?, nowMillis: Long, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    val zone = ZoneId.systemDefault()
    val times = wakeTimes.filter { it in nowMillis..(nowMillis + 86_400_000) }
    val hours = times.map { Instant.ofEpochMilli(it).atZone(zone).hour }.toSet()
    val nextHour = nextWakeAt?.let { Instant.ofEpochMilli(it).atZone(zone).hour }
    val currentHour = Instant.ofEpochMilli(nowMillis).atZone(zone).hour
    Column(modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("TODAY'S SCHEDULE", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(if (times.size == 1) "1 RUN" else "${times.size} RUNS", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        androidx.compose.foundation.Canvas(
            Modifier.fillMaxWidth().height(52.dp)
                .semantics { contentDescription = "${times.size} scheduled runs in the next 24 hours" }
        ) {
            val gap = 3.dp.toPx()
            val width = (size.width - gap * 23) / 24
            for (hour in 0..23) {
                val h = if (hour in hours) 34.dp.toPx() else 10.dp.toPx()
                drawRoundRect(
                    color = when {
                        hour == nextHour && hour in hours -> colors.tertiary
                        hour == currentHour -> colors.onSurface
                        hour in hours -> colors.primary
                        else -> colors.outlineVariant
                    },
                    topLeft = androidx.compose.ui.geometry.Offset(hour * (width + gap), size.height - h),
                    size = Size(width, h),
                    cornerRadius = androidx.compose.ui.geometry.CornerRadius(2.dp.toPx()),
                )
            }
        }
        Row(Modifier.fillMaxWidth().padding(top = 7.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            listOf("00", "06", "12", "18", "24").forEach { Text(it, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
        if (times.isEmpty()) Text("NOTHING SCHEDULED", Modifier.padding(top = 8.dp), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

// ---------------------------------------------------------------------------
// Steps list (waking/active)
// ---------------------------------------------------------------------------

@Composable
private fun NodeStepsList(steps: List<NodeStep>) {
    Column(Modifier.fillMaxWidth()) {
        Text(
            "Steps",
            style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(bottom = 8.dp),
        )
        steps.forEach { step ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(vertical = 10.dp)
                    .semantics(mergeDescendants = true) {
                        contentDescription = "${step.label}, ${step.status}, ${step.detail}"
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Led(
                    when (step.status) {
                        "completed" -> MaterialTheme.colorScheme.primary
                        "running" -> MaterialTheme.colorScheme.tertiary
                        else -> MaterialTheme.colorScheme.outline
                    }
                )
                Text(step.label, Modifier.weight(1f), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal, color = MaterialTheme.colorScheme.onSurface)
                Text(step.detail, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        }
    }
}

/** Jobs row on Status: "1 run planned today", "3 runs planned today" or "Nothing scheduled". */
internal fun runsPlannedLine(count: Int): String = when (count) {
    0 -> "Nothing scheduled"
    1 -> "1 run planned today"
    else -> "$count runs planned today"
}
