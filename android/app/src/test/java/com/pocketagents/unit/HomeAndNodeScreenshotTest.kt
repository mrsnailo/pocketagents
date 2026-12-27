package com.pocketagents.unit

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.supervisor.LifecycleState
import com.pocketagents.ui.AgentItem
import com.pocketagents.ui.HealthSnapshot
import com.pocketagents.ui.HomeScreen
import com.pocketagents.ui.NodeScreen
import com.pocketagents.ui.SessionItem
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import org.json.JSONObject
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class HomeAndNodeScreenshotTest {

    private val snapshot = HealthSnapshot(
        supervisorRssBytes = 18 * 1024 * 1024L,
        runtimeRssBytes = 42 * 1024 * 1024L,
        uptimeSec = 3600.0,
    )

    private val testAgents = listOf(
        AgentItem(
            id = "lead-gen",
            name = "Lead Gen",
            description = "Finds independent businesses and outreach drafts",
            instructions = "",
            configJson = "",
            approvalMode = "ask",
            enabled = true,
        ),
        AgentItem(
            id = "inbox-triage",
            name = "Inbox Triage",
            description = "Categorizes and summarizes incoming messages",
            instructions = "",
            configJson = "",
            approvalMode = "auto",
            enabled = true,
        ),
    )

    private val testSessions = listOf(
        SessionItem(
            id = "s1",
            agentId = "lead-gen",
            title = "Outreach Berlin",
            startedAt = 1700000000000L,
            lastMessageAt = 1700005000000L,
            lastMessage = "Found 18 independent coffee shops in Berlin.",
        ),
        SessionItem(
            id = "s2",
            agentId = "inbox-triage",
            title = "Morning scan",
            startedAt = 1700001000000L,
            lastMessageAt = 1700004000000L,
            lastMessage = "3 urgent emails require your review.",
        ),
    )

    private val safeAsk = ApprovalRequest(
        approvalId = "ask-1",
        taskId = "task-1",
        runId = "run-1",
        kind = "ext",
        toolName = "send_email",
        summary = "Send outreach email to 24 coffee shops",
        payload = JSONObject(),
        expiresAt = System.currentTimeMillis() + 3600000L,
        policy = "prompt",
        notify = true,
    )

    private val destructiveAsk = ApprovalRequest(
        approvalId = "ask-del",
        taskId = "task-2",
        runId = "run-2",
        kind = "del",
        toolName = "delete_database",
        summary = "Delete legacy contacts sqlite database",
        payload = JSONObject(),
        expiresAt = 0L,
        policy = "prompt",
        notify = true,
    )

    private fun captureScreen(
        name: String,
        mode: ThemeMode = ThemeMode.DARK,
        accent: String = "spruce",
        content: @androidx.compose.runtime.Composable () -> Unit,
    ) {
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r3-$name.png",
            roborazziOptions = RoborazziOptions(
                recordOptions = RoborazziOptions.RecordOptions(resizeScale = 1.0),
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.05f),
            )
        ) {
            PaTheme(accentId = accent, mode = mode) {
                Surface(
                    color = MaterialTheme.colorScheme.background,
                    modifier = Modifier.fillMaxSize(),
                ) {
                    content()
                }
            }
        }
    }

    // Home tests

    @Test
    fun homeAsleepNoAsksDark() {
        captureScreen("home-asleep-no-asks-dark", mode = ThemeMode.DARK) {
            HomeScreen(
                snapshot = snapshot,
                pendingCount = 0,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onOpenNode = {},
                onOpenAgent = {},
                onTogglePause = {},
                agents = testAgents,
                sessions = testSessions,
                lifecycleState = LifecycleState.ASLEEP,
                nextWakeAt = System.currentTimeMillis() + 7200000L,
                scheduleLabel = "inbox triage",
                reducedMotion = true,
            )
        }
    }

    @Test
    fun homeAsleepNoAsksLight() {
        captureScreen("home-asleep-no-asks-light", mode = ThemeMode.LIGHT) {
            HomeScreen(
                snapshot = snapshot,
                pendingCount = 0,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onOpenNode = {},
                onOpenAgent = {},
                onTogglePause = {},
                agents = testAgents,
                sessions = testSessions,
                lifecycleState = LifecycleState.ASLEEP,
                nextWakeAt = System.currentTimeMillis() + 7200000L,
                scheduleLabel = "inbox triage",
                reducedMotion = true,
            )
        }
    }

    @Test
    fun homeOneAskDark() {
        captureScreen("home-one-ask-dark", mode = ThemeMode.DARK) {
            HomeScreen(
                snapshot = snapshot,
                pendingCount = 1,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onOpenNode = {},
                onOpenAgent = {},
                onTogglePause = {},
                agents = testAgents,
                sessions = testSessions,
                pendingRequests = listOf(safeAsk),
                lifecycleState = LifecycleState.ASLEEP,
                reducedMotion = true,
            )
        }
    }

    @Test
    fun homeThreeAsksDark() {
        val ask2 = safeAsk.copy(approvalId = "ask-2", summary = "Post message to Telegram channel")
        captureScreen("home-three-asks-dark", mode = ThemeMode.DARK) {
            HomeScreen(
                snapshot = snapshot,
                pendingCount = 3,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onOpenNode = {},
                onOpenAgent = {},
                onTogglePause = {},
                agents = testAgents,
                sessions = testSessions,
                pendingRequests = listOf(safeAsk, ask2, destructiveAsk),
                lifecycleState = LifecycleState.ASLEEP,
                reducedMotion = true,
            )
        }
    }

    @Test
    fun homeZeroAgentsEmptyStateDark() {
        captureScreen("home-empty-agents-dark", mode = ThemeMode.DARK) {
            HomeScreen(
                snapshot = snapshot,
                pendingCount = 0,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onOpenNode = {},
                onOpenAgent = {},
                onTogglePause = {},
                agents = emptyList(),
                sessions = emptyList(),
                lifecycleState = LifecycleState.ASLEEP,
                reducedMotion = true,
            )
        }
    }

    @Test
    fun homeLongNamesDark() {
        val longAgents = listOf(
            AgentItem(
                id = "long-1",
                name = "Autonomous Lead Generation Specialist for Regional Coffee Markets",
                description = "Long description that exceeds standard boundaries to test typography",
                instructions = "",
                configJson = "",
                approvalMode = "ask",
                enabled = true,
            )
        )
        val longSessions = listOf(
            SessionItem(
                id = "s-long",
                agentId = "long-1",
                title = "Comprehensive search across multiple jurisdictions and directories",
                startedAt = 1700000000000L,
                lastMessageAt = 1700005000000L,
                lastMessage = "Extremely long preview line to ensure text wraps or clips cleanly with ellipsis without distorting layout.",
            )
        )
        captureScreen("home-long-names-dark", mode = ThemeMode.DARK) {
            HomeScreen(
                snapshot = snapshot,
                pendingCount = 0,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onOpenNode = {},
                onOpenAgent = {},
                onTogglePause = {},
                agents = longAgents,
                sessions = longSessions,
                lifecycleState = LifecycleState.ASLEEP,
                reducedMotion = true,
            )
        }
    }

    // Node screen tests for all 5 lifecycle states

    @Test
    fun nodeAsleepStateDark() {
        captureScreen("node-asleep-dark", mode = ThemeMode.DARK) {
            NodeScreen(
                snapshot = snapshot,
                pendingCount = 0,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onTogglePause = {},
                lifecycleState = "ASLEEP",
                isPaused = false,
                wakeTimes = listOf(System.currentTimeMillis() + 3600000L),
                nextWakeAt = System.currentTimeMillis() + 3600000L,
                spendUsd = 0.42,
                reducedMotion = true,
            )
        }
    }

    @Test
    fun nodeWakingStateDark() {
        captureScreen("node-waking-dark", mode = ThemeMode.DARK) {
            NodeScreen(
                snapshot = snapshot,
                pendingCount = 0,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onTogglePause = {},
                lifecycleState = "WAKING",
                isPaused = false,
                spendUsd = 0.42,
                reducedMotion = true,
            )
        }
    }

    @Test
    fun nodeActiveStateDark() {
        captureScreen("node-active-dark", mode = ThemeMode.DARK) {
            NodeScreen(
                snapshot = snapshot,
                pendingCount = 0,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onTogglePause = {},
                lifecycleState = "ACTIVE",
                isPaused = false,
                scheduleLabel = "Inbox triage",
                spendUsd = 1.05,
                reducedMotion = true,
            )
        }
    }

    @Test
    fun nodeIdleStateDark() {
        captureScreen("node-idle-dark", mode = ThemeMode.DARK) {
            NodeScreen(
                snapshot = snapshot,
                pendingCount = 0,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onTogglePause = {},
                lifecycleState = "IDLE",
                isPaused = false,
                lastRunAt = System.currentTimeMillis() - 600000L,
                spendUsd = 1.05,
                reducedMotion = true,
            )
        }
    }

    @Test
    fun nodeSleepingStateDark() {
        captureScreen("node-sleeping-dark", mode = ThemeMode.DARK) {
            NodeScreen(
                snapshot = snapshot,
                pendingCount = 0,
                onWake = {},
                onOpenChat = {},
                onAsks = {},
                onTogglePause = {},
                lifecycleState = "SLEEPING",
                isPaused = false,
                spendUsd = 1.05,
                reducedMotion = true,
            )
        }
    }

    // Usage and Jobs screens

    @Test
    fun jobsScreenDark() {
        captureScreen("jobs-screen-dark", mode = ThemeMode.DARK) {
            com.pocketagents.ui.schedules.SchedulesRoute(
                state = com.pocketagents.ui.schedules.SchedulesState(),
                agents = emptyList(), onBack = {}, onSave = {}, onSetEnabled = { _, _ -> }, onRunNow = {},
                onDelete = {}, onLoadRuns = {}, onOpenChat = { _, _, _ -> }, defaultAgentId = null,
            )
        }
    }
}
