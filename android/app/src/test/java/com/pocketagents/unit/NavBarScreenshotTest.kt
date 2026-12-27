package com.pocketagents.unit

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.BottomNavBar
import com.pocketagents.ui.nav.NavDestination
import com.pocketagents.ui.nav.NavState
import com.pocketagents.ui.nav.NavTab
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import org.junit.Test
import org.junit.runner.RunWith
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class NavBarScreenshotTest {

    private fun captureNav(
        tab: NavTab,
        badgeCount: Int = 0,
        mode: ThemeMode = ThemeMode.DARK,
        accent: String = "spruce",
        name: String,
    ) {
        val navState = NavState(
            backStack = listOf(NavDestination.toDestination(tab)),
            selectedTab = tab,
        )
        captureRoboImage(
            filePath = "src/test/screenshots/pa-nav-$name.png",
            roborazziOptions = RoborazziOptions(
                recordOptions = RoborazziOptions.RecordOptions(resizeScale = 1.0)
            )
        ) {
            PaTheme(accentId = accent, mode = mode) {
                Surface(color = MaterialTheme.colorScheme.background) {
                    BottomNavBar(
                        navState = navState,
                        pendingCount = badgeCount,
                        onTabSelected = {},
                    )
                }
            }
        }
    }

    @Test
    fun navBarSelectedTabsSpruceDark() {
        NavTab.values().forEach { tab ->
            captureNav(
                tab = tab,
                badgeCount = if (tab == NavTab.Asks) 3 else 0,
                mode = ThemeMode.DARK,
                accent = "spruce",
                name = "${tab.name.lowercase()}-spruce-dark"
            )
        }
    }

    @Test
    fun navBarSelectedTabsSpruceLight() {
        NavTab.values().forEach { tab ->
            captureNav(
                tab = tab,
                badgeCount = if (tab == NavTab.Asks) 3 else 0,
                mode = ThemeMode.LIGHT,
                accent = "spruce",
                name = "${tab.name.lowercase()}-spruce-light"
            )
        }
    }

    @Test
    fun navBarSelectedTabsRoseDark() {
        NavTab.values().forEach { tab ->
            captureNav(
                tab = tab,
                badgeCount = if (tab == NavTab.Asks) 3 else 0,
                mode = ThemeMode.DARK,
                accent = "rose",
                name = "${tab.name.lowercase()}-rose-dark"
            )
        }
    }

    @Test
    fun navBarBadgeCounts() {
        listOf(0, 3, 12).forEach { count ->
            captureNav(
                tab = NavTab.Agents,
                badgeCount = count,
                mode = ThemeMode.DARK,
                accent = "spruce",
                name = "badge-$count-spruce-dark"
            )
        }
    }
}
