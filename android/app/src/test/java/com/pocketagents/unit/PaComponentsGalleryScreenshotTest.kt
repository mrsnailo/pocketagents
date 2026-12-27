package com.pocketagents.unit

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.supervisor.LifecycleState
import com.pocketagents.ui.components.AskCard
import com.pocketagents.ui.components.AskTier
import com.pocketagents.ui.components.EmptyState
import com.pocketagents.ui.components.FloatingSaveBar
import com.pocketagents.ui.components.NodeShape
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonGroup
import com.pocketagents.ui.components.PaButtonGroupOption
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaFilterChip
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.components.PaSwitchItem
import com.pocketagents.ui.components.SectionHeader
import com.pocketagents.ui.components.StatusDot
import com.pocketagents.ui.components.WavyProgress
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import org.json.JSONObject
import org.junit.Test
import org.junit.runner.RunWith
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PaComponentsGalleryScreenshotTest {

    private fun capture(accent: String, mode: ThemeMode, name: String, content: @Composable () -> Unit) {
        captureRoboImage(
            filePath = "src/test/screenshots/pa-components-$name.png",
            roborazziOptions = RoborazziOptions(recordOptions = RoborazziOptions.RecordOptions(resizeScale = 1.0)),
        ) {
            PaTheme(accentId = accent, mode = mode) {
                content()
            }
        }
    }

    @Test
    fun `button kinds one spruce light`() = capture("spruce", ThemeMode.LIGHT, "button-kinds-1-spruce-light") { ButtonKindsGallery1() }

    @Test
    fun `button kinds one spruce dark`() = capture("spruce", ThemeMode.DARK, "button-kinds-1-spruce-dark") { ButtonKindsGallery1() }

    @Test
    fun `button kinds one ocean light`() = capture("ocean", ThemeMode.LIGHT, "button-kinds-1-ocean-light") { ButtonKindsGallery1() }

    @Test
    fun `button kinds one ocean dark`() = capture("ocean", ThemeMode.DARK, "button-kinds-1-ocean-dark") { ButtonKindsGallery1() }

    @Test
    fun `button kinds two spruce light`() = capture("spruce", ThemeMode.LIGHT, "button-kinds-2-spruce-light") { ButtonKindsGallery2() }

    @Test
    fun `button kinds two spruce dark`() = capture("spruce", ThemeMode.DARK, "button-kinds-2-spruce-dark") { ButtonKindsGallery2() }

    @Test
    fun `button kinds two ocean light`() = capture("ocean", ThemeMode.LIGHT, "button-kinds-2-ocean-light") { ButtonKindsGallery2() }

    @Test
    fun `button kinds two ocean dark`() = capture("ocean", ThemeMode.DARK, "button-kinds-2-ocean-dark") { ButtonKindsGallery2() }

    @Test
    fun `button group spruce light`() = capture("spruce", ThemeMode.LIGHT, "button-group-spruce-light") { ButtonGroupGallery() }

    @Test
    fun `button group spruce dark`() = capture("spruce", ThemeMode.DARK, "button-group-spruce-dark") { ButtonGroupGallery() }

    @Test
    fun `button group ocean light`() = capture("ocean", ThemeMode.LIGHT, "button-group-ocean-light") { ButtonGroupGallery() }

    @Test
    fun `button group ocean dark`() = capture("ocean", ThemeMode.DARK, "button-group-ocean-dark") { ButtonGroupGallery() }

    @Test
    fun `lists small spruce light`() = capture("spruce", ThemeMode.LIGHT, "lists-small-spruce-light") { ListsGallery() }

    @Test
    fun `lists small spruce dark`() = capture("spruce", ThemeMode.DARK, "lists-small-spruce-dark") { ListsGallery() }

    @Test
    fun `lists small ocean light`() = capture("ocean", ThemeMode.LIGHT, "lists-small-ocean-light") { ListsGallery() }

    @Test
    fun `lists small ocean dark`() = capture("ocean", ThemeMode.DARK, "lists-small-ocean-dark") { ListsGallery() }

    @Test
    fun `lists medium spruce light`() = capture("spruce", ThemeMode.LIGHT, "lists-medium-spruce-light") { ListsMediumGallery() }

    @Test
    fun `lists medium spruce dark`() = capture("spruce", ThemeMode.DARK, "lists-medium-spruce-dark") { ListsMediumGallery() }

    @Test
    fun `lists medium ocean light`() = capture("ocean", ThemeMode.LIGHT, "lists-medium-ocean-light") { ListsMediumGallery() }

    @Test
    fun `lists medium ocean dark`() = capture("ocean", ThemeMode.DARK, "lists-medium-ocean-dark") { ListsMediumGallery() }

    @Test
    fun `lists large spruce light`() = capture("spruce", ThemeMode.LIGHT, "lists-large-spruce-light") { ListsLargeGallery() }

    @Test
    fun `lists large spruce dark`() = capture("spruce", ThemeMode.DARK, "lists-large-spruce-dark") { ListsLargeGallery() }

    @Test
    fun `lists large ocean light`() = capture("ocean", ThemeMode.LIGHT, "lists-large-ocean-light") { ListsLargeGallery() }

    @Test
    fun `lists large ocean dark`() = capture("ocean", ThemeMode.DARK, "lists-large-ocean-dark") { ListsLargeGallery() }

    @Test
    fun `rows spruce light`() = capture("spruce", ThemeMode.LIGHT, "rows-spruce-light") { RowsGallery() }

    @Test
    fun `rows spruce dark`() = capture("spruce", ThemeMode.DARK, "rows-spruce-dark") { RowsGallery() }

    @Test
    fun `rows ocean light`() = capture("ocean", ThemeMode.LIGHT, "rows-ocean-light") { RowsGallery() }

    @Test
    fun `rows ocean dark`() = capture("ocean", ThemeMode.DARK, "rows-ocean-dark") { RowsGallery() }

    @Test
    fun `cards spruce light`() = capture("spruce", ThemeMode.LIGHT, "cards-spruce-light") { CardsGallery() }

    @Test
    fun `cards spruce dark`() = capture("spruce", ThemeMode.DARK, "cards-spruce-dark") { CardsGallery() }

    @Test
    fun `cards ocean light`() = capture("ocean", ThemeMode.LIGHT, "cards-ocean-light") { CardsGallery() }

    @Test
    fun `cards ocean dark`() = capture("ocean", ThemeMode.DARK, "cards-ocean-dark") { CardsGallery() }

    @Test
    fun `destructive card spruce light`() = capture("spruce", ThemeMode.LIGHT, "cards-del-spruce-light") { DestructiveCardGallery() }

    @Test
    fun `destructive card spruce dark`() = capture("spruce", ThemeMode.DARK, "cards-del-spruce-dark") { DestructiveCardGallery() }

    @Test
    fun `destructive card ocean light`() = capture("ocean", ThemeMode.LIGHT, "cards-del-ocean-light") { DestructiveCardGallery() }

    @Test
    fun `destructive card ocean dark`() = capture("ocean", ThemeMode.DARK, "cards-del-ocean-dark") { DestructiveCardGallery() }

    @Test
    fun `empty state spruce light`() = capture("spruce", ThemeMode.LIGHT, "empty-spruce-light") { EmptyStateGallery() }

    @Test
    fun `empty state spruce dark`() = capture("spruce", ThemeMode.DARK, "empty-spruce-dark") { EmptyStateGallery() }

    @Test
    fun `empty state ocean light`() = capture("ocean", ThemeMode.LIGHT, "empty-ocean-light") { EmptyStateGallery() }

    @Test
    fun `empty state ocean dark`() = capture("ocean", ThemeMode.DARK, "empty-ocean-dark") { EmptyStateGallery() }

    @Test
    fun `progress spruce light`() = capture("spruce", ThemeMode.LIGHT, "progress-spruce-light") { ProgressGallery() }

    @Test
    fun `progress spruce dark`() = capture("spruce", ThemeMode.DARK, "progress-spruce-dark") { ProgressGallery() }

    @Test
    fun `progress ocean light`() = capture("ocean", ThemeMode.LIGHT, "progress-ocean-light") { ProgressGallery() }

    @Test
    fun `progress ocean dark`() = capture("ocean", ThemeMode.DARK, "progress-ocean-dark") { ProgressGallery() }

    @Test
    fun `node shape morphs one spruce light`() {
        capture("spruce", ThemeMode.LIGHT, "node-shape-morphs-1-light") { NodeShapeMorphsGallery(listOf(0, 1, 2)) }
    }

    @Test
    fun `node shape morphs two spruce light`() {
        capture("spruce", ThemeMode.LIGHT, "node-shape-morphs-2-light") { NodeShapeMorphsGallery(listOf(3, 4)) }
    }

    @Test
    fun `buttons font scale 2`() {
        captureFS("buttons")
    }

    @Test
    fun `lists font scale 2`() {
        captureFS("lists")
    }

    private fun captureFS(part: String) {
        captureRoboImage(
            filePath = "src/test/screenshots/pa-components-fontScale2-$part.png",
            roborazziOptions = RoborazziOptions(recordOptions = RoborazziOptions.RecordOptions(resizeScale = 1.0)),
        ) {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
                PaTheme(accentId = "spruce", mode = ThemeMode.LIGHT) {
                    if (part == "buttons") {
                        ButtonKindsGallery2()
                    } else {
                        ListsGallery()
                    }
                }
            }
        }
    }
}

@Composable
fun ButtonKindsGallery1() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        SectionHeader(title = "Buttons")
        PaButton(label = "Filled", onClick = {})
        PaButton(label = "Tonal", onClick = {}, kind = PaButtonKind.TONAL)
        PaButton(label = "Outlined", onClick = {}, kind = PaButtonKind.OUTLINED)
        PaButton(label = "Text", onClick = {}, kind = PaButtonKind.TEXT)
        PaButton(label = "Danger", onClick = {}, kind = PaButtonKind.DANGER)
    }
}

@Composable
fun ButtonKindsGallery2() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        SectionHeader(title = "Danger outlined")
        PaButton(label = "Danger outlined", onClick = {}, kind = PaButtonKind.DANGER_OUTLINED)
        Spacer(modifier = Modifier.height(4.dp))
        SectionHeader(title = "Ask")
        PaButton(label = "Ask", onClick = {}, kind = PaButtonKind.ASK)
        Spacer(modifier = Modifier.height(4.dp))
        SectionHeader(title = "Disabled")
        PaButton(label = "Disabled", onClick = {}, enabled = false)
    }
}

@Composable
fun ButtonGroupGallery() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        SectionHeader(title = "Button group")
        PaButtonGroup(
            options = listOf(
                PaButtonGroupOption(id = "system", label = "System"),
                PaButtonGroupOption(id = "light", label = "Light"),
                PaButtonGroupOption(id = "dark", label = "Dark"),
            ),
            selectedId = "light",
            onSelect = {},
        )
        SectionHeader(title = "Chips")
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PaFilterChip(label = "All", selected = true, onClick = {})
            PaFilterChip(label = "On", selected = false, onClick = {})
            PaFilterChip(label = "Off", selected = false, onClick = {}, enabled = false)
        }
        SectionHeader(title = "Floating save bar")
        FloatingSaveBar(visible = true, onDiscard = {}, onSave = {})
        Spacer(modifier = Modifier.height(4.dp))
    }
}

@Composable
fun ListsGallery() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        SectionHeader(title = "List group of one")
        PaListGroup {
            PaListItem(headline = "Inbox triage", index = 0, count = 1, supporting = "Morning sweep")
        }
        SectionHeader(title = "List group of two")
        PaListGroup {
            PaListItem(headline = "Inbox triage", index = 0, count = 2, supporting = "Morning sweep")
            PaListItem(headline = "Research scout", index = 1, count = 2, meta = "3 memos")
        }
        Spacer(modifier = Modifier.height(4.dp))
    }
}

@Composable
fun ListsMediumGallery() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        SectionHeader(title = "List group of three")
        PaListGroup {
            PaListItem(headline = "Inbox triage", index = 0, count = 3)
            PaListItem(headline = "Research scout", index = 1, count = 3)
            PaListItem(headline = "Lead gen", index = 2, count = 3)
        }
        Spacer(modifier = Modifier.height(4.dp))
    }
}

@Composable
fun ListsLargeGallery() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        SectionHeader(title = "List group of five")
        PaListGroup {
            PaListItem(headline = "Inbox triage", index = 0, count = 5)
            PaListItem(headline = "Research scout", index = 1, count = 5)
            PaListItem(headline = "Lead gen", index = 2, count = 5)
            PaListItem(headline = "Archive", index = 3, count = 5)
            PaListItem(headline = "Monitor", index = 4, count = 5)
        }
        Spacer(modifier = Modifier.height(4.dp))
    }
}

@Composable
fun RowsGallery() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        SectionHeader(title = "Long text clamp")
        PaListGroup {
            PaListItem(
                headline = "A very long headline that wraps across two lines and truncates with an ellipsis when it overflows the row",
                index = 0,
                count = 1,
                supporting = "Supporting text also clamps at two lines even when it is long enough to overflow",
            )
        }
        SectionHeader(title = "Switches")
        PaListGroup {
            PaSwitchItem(headline = "Web search", checked = true, onToggle = {}, index = 0, count = 2)
            PaSwitchItem(headline = "Shell access", checked = false, onToggle = {}, index = 1, count = 2)
        }
        Spacer(modifier = Modifier.height(4.dp))
    }
}

@Composable
fun CardsGallery() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        SectionHeader(title = "Ask cards")
        AskCard(
            request = sampleAsk(id = "ext", title = "Send the outreach email to 24 shops", kind = "ext"),
            tier = AskTier.EXT,
            actions = {
                PaButton(label = "Decline", onClick = {}, kind = PaButtonKind.TEXT)
                PaButton(label = "Approve and send", onClick = {}, kind = PaButtonKind.ASK)
            },
        )
        Spacer(modifier = Modifier.height(4.dp))
        AskCard(
            request = sampleAsk(id = "write", title = "Install csv-tools 2.0", kind = "write"),
            tier = AskTier.WRITE,
            actions = {
                PaButton(label = "Decline", onClick = {}, kind = PaButtonKind.TEXT)
                PaButton(label = "Approve", onClick = {})
            },
        )
    }
}

@Composable
fun DestructiveCardGallery() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        SectionHeader(title = "Destructive card")
        AskCard(
            request = sampleAsk(id = "del", title = "Delete 412 stale memory notes", kind = "del"),
            tier = AskTier.DEL,
            actions = {
                PaButton(label = "Decline", onClick = {}, kind = PaButtonKind.TEXT)
                PaButton(label = "Confirm delete", onClick = {}, kind = PaButtonKind.DANGER)
            },
        )
        Spacer(modifier = Modifier.height(4.dp))
    }
}

@Composable
fun EmptyStateGallery() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        SectionHeader(title = "Empty state")
        EmptyState(
            title = "Nothing waiting",
            body = "Agents ask here before they send, delete or install anything.",
            shape = LifecycleState.IDLE,
            reducedMotion = true,
            action = { PaButton(label = "See all asks", onClick = {}) },
        )
    }
}

@Composable
fun ProgressGallery() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        SectionHeader(title = "Wavy progress")
        WavyProgress(reducedMotion = true, phase = 1.0472f)
        SectionHeader(title = "Status dot")
        StatusDot(text = "Needs you", color = androidx.compose.material3.MaterialTheme.colorScheme.error)
        StatusDot(text = "Working")
        SectionHeader(title = "Node shapes")
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            NodeShape(state = LifecycleState.ASLEEP, size = 56.dp, reducedMotion = true)
            NodeShape(state = LifecycleState.WAKING, size = 56.dp, reducedMotion = true)
            NodeShape(state = LifecycleState.ACTIVE, size = 56.dp, reducedMotion = true)
            NodeShape(state = LifecycleState.IDLE, size = 56.dp, reducedMotion = true)
            NodeShape(state = LifecycleState.SLEEPING, size = 56.dp, reducedMotion = true)
        }
        Spacer(modifier = Modifier.height(4.dp))
    }
}

private val morphTransitions = listOf(
    LifecycleState.ASLEEP to LifecycleState.WAKING,
    LifecycleState.WAKING to LifecycleState.ACTIVE,
    LifecycleState.ACTIVE to LifecycleState.IDLE,
    LifecycleState.IDLE to LifecycleState.SLEEPING,
    LifecycleState.SLEEPING to LifecycleState.ASLEEP,
)

@Composable
fun NodeShapeMorphsGallery(rows: List<Int>) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        for (i in rows) {
            val (from, to) = morphTransitions[i]
            SectionHeader(title = "${from.name} to ${to.name}")
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                NodeShape(state = to, size = 72.dp, fromState = from, progress = 0f, reducedMotion = true)
                NodeShape(state = to, size = 72.dp, fromState = from, progress = 0.5f, reducedMotion = true)
                NodeShape(state = to, size = 72.dp, fromState = from, progress = 1f, reducedMotion = true)
            }
        }
        Spacer(modifier = Modifier.height(4.dp))
    }
}

private fun sampleAsk(id: String, title: String, kind: String): ApprovalRequest = ApprovalRequest(
    approvalId = id,
    taskId = "task-1",
    runId = "run-1",
    kind = kind,
    toolName = "web.search",
    summary = title,
    payload = JSONObject().apply { put("riskTier", kind) },
    expiresAt = 0L,
    policy = "ask",
    notify = false,
)
