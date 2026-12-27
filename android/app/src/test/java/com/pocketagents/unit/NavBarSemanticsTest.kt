package com.pocketagents.unit

import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.dp
import com.pocketagents.BottomNavBar
import com.pocketagents.ui.nav.NavDestination
import com.pocketagents.ui.nav.NavState
import com.pocketagents.ui.nav.NavTab
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.robolectric.annotation.Config

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
class NavBarSemanticsTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun navItemsHaveTabRoleAndSelectionState() {
        val navState = NavState(
            backStack = listOf(NavDestination.Agents),
            selectedTab = NavTab.Agents,
        )

        composeRule.setContent {
            PaTheme(accentId = "spruce", mode = ThemeMode.LIGHT) {
                BottomNavBar(
                    navState = navState,
                    pendingCount = 3,
                    onTabSelected = {},
                )
            }
        }

        // In merged tree, the tab node merges text and role
        composeRule.onNode(hasText("Agents"), useUnmergedTree = false)
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab))
            .assertIsSelected()

        listOf("Asks", "Memory", "Settings").forEach { label ->
            composeRule.onNode(hasText(label), useUnmergedTree = false)
                .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab))
                .assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, false))
        }
    }

    @Test
    fun navTabSelectionDispatchesClick() {
        val navState = NavState(
            backStack = listOf(NavDestination.Agents),
            selectedTab = NavTab.Agents,
        )
        val selectedTabs = mutableListOf<NavTab>()

        composeRule.setContent {
            PaTheme(accentId = "spruce", mode = ThemeMode.LIGHT) {
                BottomNavBar(
                    navState = navState,
                    pendingCount = 0,
                    onTabSelected = { selectedTabs.add(it) },
                )
            }
        }

        // Perform click semantic action on each tab
        composeRule.onNode(hasText("Asks"), useUnmergedTree = false)
            .performSemanticsAction(SemanticsActions.OnClick)
        assertEquals(listOf(NavTab.Asks), selectedTabs)

        composeRule.onNode(hasText("Memory"), useUnmergedTree = false)
            .performSemanticsAction(SemanticsActions.OnClick)
        assertEquals(listOf(NavTab.Asks, NavTab.Memory), selectedTabs)

        composeRule.onNode(hasText("Settings"), useUnmergedTree = false)
            .performSemanticsAction(SemanticsActions.OnClick)
        assertEquals(listOf(NavTab.Asks, NavTab.Memory, NavTab.Settings), selectedTabs)
    }
}
