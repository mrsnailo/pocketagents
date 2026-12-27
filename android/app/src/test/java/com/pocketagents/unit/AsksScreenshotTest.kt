package com.pocketagents.unit

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.AsksScreen
import com.pocketagents.ui.RecentDecision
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
class AsksScreenshotTest {

    private val extAsk = ApprovalRequest(
        approvalId = "ask-ext",
        taskId = "lead-gen",
        runId = "run-1",
        kind = "ext",
        toolName = "send_email",
        summary = "Send outreach email to 24 independent coffee shops in Berlin",
        payload = JSONObject(),
        expiresAt = System.currentTimeMillis() + 1800000L,
        policy = "prompt",
        notify = true,
    )

    private val writeAsk = ApprovalRequest(
        approvalId = "ask-write",
        taskId = "lead-gen",
        runId = "run-2",
        kind = "write",
        toolName = "save_prospects",
        summary = "Save 24 prospect records to phone sqlite memory",
        payload = JSONObject(),
        expiresAt = 0L,
        policy = "prompt",
        notify = false,
    )

    private val delAsk = ApprovalRequest(
        approvalId = "ask-del",
        taskId = "system",
        runId = "run-3",
        kind = "del",
        toolName = "delete_table",
        summary = "Drop legacy sqlite table 'contacts_v1'",
        payload = JSONObject(),
        expiresAt = 0L,
        policy = "prompt",
        notify = true,
    )

    private val recent = listOf(
        RecentDecision(title = "Fetch shop directory", approved = true, timeStr = "10:14"),
        RecentDecision(title = "Delete temporary scratchpad", approved = false, timeStr = "09:30"),
    )

    private fun capture(
        name: String,
        mode: ThemeMode = ThemeMode.DARK,
        accent: String = "spruce",
        content: @androidx.compose.runtime.Composable () -> Unit,
    ) {
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r4-$name.png",
            roborazziOptions = RoborazziOptions(recordOptions = RoborazziOptions.RecordOptions(resizeScale = 1.0)),
        ) {
            PaTheme(accentId = accent, mode = mode) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    content()
                }
            }
        }
    }

    @Test
    fun asksEmptyDark() {
        capture("asks-empty-dark", mode = ThemeMode.DARK) {
            AsksScreen(
                requests = emptyList(),
                onApprove = {},
                onDecline = {},
                recentDecisions = recent,
            )
        }
    }

    @Test
    fun asksEmptyLight() {
        capture("asks-empty-light", mode = ThemeMode.LIGHT) {
            AsksScreen(
                requests = emptyList(),
                onApprove = {},
                onDecline = {},
                recentDecisions = recent,
            )
        }
    }

    @Test
    fun asksOneExtDark() {
        capture("asks-one-ext-dark", mode = ThemeMode.DARK) {
            AsksScreen(
                requests = listOf(extAsk),
                onApprove = {},
                onDecline = {},
                recentDecisions = recent,
            )
        }
    }

    @Test
    fun asksOneWriteDark() {
        capture("asks-one-write-dark", mode = ThemeMode.DARK) {
            AsksScreen(
                requests = listOf(writeAsk),
                onApprove = {},
                onDecline = {},
                recentDecisions = recent,
            )
        }
    }

    @Test
    fun asksOneDelDark() {
        capture("asks-one-del-dark", mode = ThemeMode.DARK) {
            AsksScreen(
                requests = listOf(delAsk),
                onApprove = {},
                onDecline = {},
                recentDecisions = recent,
            )
        }
    }

    @Test
    fun asksThreeMixedDark() {
        capture("asks-three-mixed-dark", mode = ThemeMode.DARK) {
            AsksScreen(
                requests = listOf(extAsk, writeAsk, delAsk),
                onApprove = {},
                onDecline = {},
                recentDecisions = recent,
            )
        }
    }
}
