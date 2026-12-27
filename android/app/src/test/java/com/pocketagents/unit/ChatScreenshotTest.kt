package com.pocketagents.unit

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Rule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.ui.*
import com.pocketagents.ui.blocks.Block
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
class ChatScreenshotTest {

    private val leadGen = AgentItem(
        id = "agent-lead-gen",
        name = "Lead Gen",
        description = "Finds independent coffee shops and drafts outreach",
        instructions = "Draft friendly emails",
        configJson = """{"modelGroup":"@fast"}""",
        approvalMode = "ask_first",
        enabled = true,
    )

    private val sampleAsk = ApprovalRequest(
        approvalId = "ask-send-outreach",
        taskId = "lead-gen",
        runId = "run-101",
        kind = "ext",
        toolName = "send_email",
        summary = "Send outreach email to 24 independent coffee shops in Berlin and Hamburg",
        payload = JSONObject(),
        expiresAt = System.currentTimeMillis() + 600000L,
        policy = "prompt",
        notify = true,
    )

    private val baseMessages = listOf(
        ChatMessage(
            id = "m1",
            sender = Sender.USER,
            text = "Find independent coffee shops in Berlin that might need roasted beans.",
            timestamp = "10:14",
            createdAt = 1730000000000L,
        ),
        ChatMessage(
            id = "m2",
            sender = Sender.AGENT,
            text = "Found 24 candidate specialty cafes in Mitte, Kreuzberg, and Prenzlauer Berg.",
            timestamp = "10:15",
            agent = "Lead Gen",
            createdAt = 1730000000000L,
            toolCalls = listOf(
                ToolCall(name = "web_search(Berlin specialty coffee)", status = ToolStatus.DONE, result = "24 results"),
            ),
        ),
    )

    @get:Rule val compose = createComposeRule()

    private fun capture(name: String, dark: Boolean, state: ChatUiState) {
        compose.mainClock.autoAdvance = false
        compose.setContent {
            PaTheme(mode = if (dark) ThemeMode.DARK else ThemeMode.LIGHT) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    ChatScreen(uiState = state, selectedAgent = leadGen.id, reducedMotion = true)
                }
            }
        }
        val message = state.messages.lastOrNull { it.sender == Sender.AGENT }
        val block = message?.blocks?.firstOrNull()
        val expected = when (block) {
            is Block.Code -> block.code.lineSequence().first()
            is Block.Table -> block.headers.first()
            else -> message?.text?.lineSequence()?.firstOrNull { it.isNotBlank() }?.take(24)?.replace("**", "")
        }
        if (expected != null) compose.waitUntil(10_000) {
            compose.mainClock.advanceTimeByFrame()
            compose.onAllNodes(hasText(expected, substring = true)).fetchSemanticsNodes().isNotEmpty()
        }
        compose.mainClock.advanceTimeBy(32)
        compose.waitForIdle()
        compose.onRoot().captureRoboImage(
            filePath = "src/test/screenshots/pa-r5-$name-${if (dark) "dark" else "light"}.png",
            roborazziOptions = RoborazziOptions(compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.085f)),
        )
    }

    @Test
    fun chatEmptyDark() {
        capture(
            name = "chat-empty",
            dark = true,
            state = ChatUiState(
                agents = listOf(leadGen),
                messages = emptyList(),
            ),
        )
    }

    @Test
    fun chatEmptyLight() {
        capture(
            name = "chat-empty",
            dark = false,
            state = ChatUiState(
                agents = listOf(leadGen),
                messages = emptyList(),
            ),
        )
    }

    @Test
    fun chatLongThreadDark() {
        val longMessages = baseMessages + listOf(
            ChatMessage(
                id = "m3",
                sender = Sender.USER,
                text = "Draft a warm intro email offering a 24-pod sample box.",
                timestamp = "10:16",
                createdAt = 1730000000000L,
            ),
            ChatMessage(
                id = "m4",
                sender = Sender.AGENT,
                text = "Here is the drafted proposal for shop owner-operators:\n\n" +
                    "**Subject:** Fresh espresso pods for your counter\n\n" +
                    "Hi, we roast specialty espresso pods for independent cafes. Would a sample box be helpful for your team?",
                timestamp = "10:17",
                agent = "Lead Gen",
                createdAt = 1730000000000L,
            ),
        )
        capture(
            name = "chat-long-thread",
            dark = true,
            state = ChatUiState(
                agents = listOf(leadGen),
                messages = longMessages,
            ),
        )
    }

    @Test
    fun chatTypingDark() {
        capture(
            name = "chat-typing",
            dark = true,
            state = ChatUiState(
                agents = listOf(leadGen),
                messages = baseMessages,
                isAwaitingResponse = true,
                selectedAgentId = leadGen.id,
            ),
        )
    }

    @Test
    fun chatInlineAskDark() {
        capture(
            name = "chat-inline-ask",
            dark = true,
            state = ChatUiState(
                agents = listOf(leadGen),
                messages = baseMessages,
                pendingApproval = sampleAsk,
                pendingApprovalAgentId = leadGen.id,
            ),
        )
    }

    @Test
    fun chatCodeBlockDark() {
        val codeMessage = listOf(
            ChatMessage(
                id = "m-code",
                sender = Sender.AGENT,
                text = "You can query the saved cafes directly with SQL:\n\n```sql\nSELECT name, district, contact_email\nFROM cafes\nWHERE roasted_in_house = 0\nLIMIT 10;\n```",
                timestamp = "10:20",
                agent = "Lead Gen",
                createdAt = 1730000000000L,
                blocks = listOf(
                    Block.Code(
                        id = "b-code-1",
                        code = "SELECT name, district, contact_email\nFROM cafes\nWHERE roasted_in_house = 0\nLIMIT 10;",
                        language = "sql",
                    ),
                ),
            ),
        )
        capture(
            name = "chat-code-block",
            dark = true,
            state = ChatUiState(
                agents = listOf(leadGen),
                messages = codeMessage,
            ),
        )
    }

    @Test
    fun chatTableDark() {
        val tableMessage = listOf(
            ChatMessage(
                id = "m-table",
                sender = Sender.AGENT,
                text = "Overview of outreach targets:\n\n| District | Cafes | Status |\n|---|---|---|\n| Mitte | 8 | Ready |\n| Kreuzberg | 10 | Ready |\n| Neukölln | 6 | Review |",
                timestamp = "10:22",
                agent = "Lead Gen",
                createdAt = 1730000000000L,
                blocks = listOf(
                    Block.Table(
                        id = "b-table-1",
                        headers = listOf("District", "Cafes", "Status"),
                        rows = listOf(
                            listOf("Mitte", "8", "Ready"),
                            listOf("Kreuzberg", "10", "Ready"),
                            listOf("Neukölln", "6", "Review"),
                        ),
                    ),
                ),
            ),
        )
        capture(
            name = "chat-table",
            dark = true,
            state = ChatUiState(
                agents = listOf(leadGen),
                messages = tableMessage,
            ),
        )
    }

    @Test
    fun chatLongWordAndRtlDark() {
        val complexMessages = listOf(
            ChatMessage(
                id = "m-longword",
                sender = Sender.USER,
                text = "Rindfleischetikettierungsüberwachungsaufgabenübertragungsgesetz",
                timestamp = "10:25",
                createdAt = 1730000000000L,
            ),
            ChatMessage(
                id = "m-rtl",
                sender = Sender.AGENT,
                text = "مرحبا بك! هذا نص باللغة العربية لاختبار اتجاه النص والمحاذاة بشكل سليم.",
                timestamp = "10:26",
                agent = "Lead Gen",
                createdAt = 1730000000000L,
            ),
        )
        capture(
            name = "chat-long-word-rtl",
            dark = true,
            state = ChatUiState(
                agents = listOf(leadGen),
                messages = complexMessages,
            ),
        )
    }
}
