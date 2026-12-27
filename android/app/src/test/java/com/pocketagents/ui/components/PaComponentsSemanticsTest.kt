package com.pocketagents.ui.components

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTouchHeightIsEqualTo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PaComponentsSemanticsTest {

    @get:Rule
    val composeRule = createComposeRule()

    private fun setContent(content: @androidx.compose.runtime.Composable () -> Unit) {
        composeRule.setContent {
            PaTheme(accentId = "spruce", mode = ThemeMode.LIGHT) {
                content()
            }
        }
    }

    @Test
    fun `switch item exposes role switch`() {
        setContent {
            PaSwitchItem(headline = "Web search", checked = true, onToggle = {})
        }
        val row = composeRule.onNodeWithText("Web search").fetchSemanticsNode()
        val switchNode = row.children.first { it.config.contains(SemanticsProperties.ToggleableState) }
        assertEquals(ToggleableState.On, switchNode.config[SemanticsProperties.ToggleableState])
        assertEquals(Role.Switch, switchNode.config[SemanticsProperties.Role])
    }

    @Test
    fun `switch row is at least 48dp tall`() {
        setContent {
            PaSwitchItem(headline = "Web search", checked = false, onToggle = {})
        }
        composeRule.onNodeWithText("Web search").assertHeightIsAtLeast(48.dp)
    }

    @Test
    fun `button group options expose radio semantics`() {
        var selectedId = "light"
        setContent {
            MaterialTheme {
                PaButtonGroup(
                    options = listOf(
                        PaButtonGroupOption(id = "system", label = "System"),
                        PaButtonGroupOption(id = "light", label = "Light"),
                        PaButtonGroupOption(id = "dark", label = "Dark"),
                    ),
                    selectedId = selectedId,
                    onSelect = { selectedId = it },
                )
            }
        }
        val node = composeRule.onNodeWithText("Light").fetchSemanticsNode()
        assertEquals(Role.RadioButton, node.config[SemanticsProperties.Role])
        composeRule.onNodeWithText("Light").assertIsSelected()
    }

    @Test
    fun `filter chip exposes selected state`() {
        setContent {
            Column {
                PaFilterChip(label = "All", selected = true, onClick = {})
                PaFilterChip(label = "On", selected = false, onClick = {})
            }
        }
        composeRule.onNodeWithText("All").assertIsSelected()
    }

    @Test
    fun `filled button touch target is 48dp`() {
        setContent {
            PaButton(label = "Save", onClick = {})
        }
        composeRule.onNodeWithText("Save").assertTouchHeightIsEqualTo(48.dp)
    }

    @Test
    fun `text button touch target is 48dp tall`() {
        setContent {
            PaButton(label = "Save", onClick = {}, kind = PaButtonKind.TEXT)
        }
        composeRule.onNodeWithText("Save").assertTouchHeightIsEqualTo(48.dp)
    }

    @Test
    fun `list item with click is 48dp tall`() {
        setContent {
            PaListItem(headline = "Inbox triage", onClick = {})
        }
        composeRule.onNodeWithText("Inbox triage").assertHeightIsAtLeast(48.dp)
    }

    @Test
    fun `node shape is decorative and never announces the lifecycle`() {
        setContent {
            NodeShape(state = com.pocketagents.supervisor.LifecycleState.WAKING, size = 64.dp)
        }
        // R5: the status word beside the shape is announced; "Waking up" is runtime detail.
        composeRule.onNodeWithContentDescription("Waking up").assertDoesNotExist()
    }

    @Test
    fun `floating save bar buttons are 48dp tall`() {
        setContent {
            Column {
                FloatingSaveBar(visible = true, onDiscard = {}, onSave = {})
            }
        }
        composeRule.onNodeWithText("Discard").assertTouchHeightIsEqualTo(48.dp)
        composeRule.onNodeWithText("Save").assertTouchHeightIsEqualTo(48.dp)
    }

    @Test
    fun switchItemNamesItsSwitch() {
        setContent { PaSwitchItem(headline = "Floating button", checked = false, onToggle = {}) }
        val node = composeRule.onNodeWithContentDescription("Floating button").fetchSemanticsNode()
        assertEquals(Role.Switch, node.config[SemanticsProperties.Role])
    }
}
