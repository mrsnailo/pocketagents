package com.pocketagents.unit

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.Modifier
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34], qualifiers = "w800dp-h1280dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class R9TabletScreenshotTest {
    @get:Rule val compose = createComposeRule()
    @Test fun tabletWidthDoesNotBreakRootsAndPushedScreens() {
        compose.mainClock.autoAdvance = false
        var current by mutableStateOf("home-populated")
        compose.setContent {
            PaTheme(mode = ThemeMode.LIGHT) {
                key(current) {
                    Surface(Modifier.fillMaxSize()) {
                        R9MatrixScreenshotTest("spruce", ThemeMode.LIGHT, 1f, current).Screen()
                    }
                }
            }
        }
        listOf("home-populated", "node-asleep", "asks-multiple", "chat-markdown", "memory-populated",
            "settings-general", "agent-settings", "jobs-populated", "usage-cap").forEach { screen ->
            compose.runOnUiThread { current = screen }
            compose.mainClock.advanceTimeBy(32)
            if (screen == "chat-markdown") compose.waitUntil(10_000) {
                compose.mainClock.advanceTimeByFrame()
                compose.onAllNodes(hasText("Results", substring = true)).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onAllNodes(isRoot()).onLast().captureRoboImage(
                "src/test/screenshots/r9/tablet-$screen.png",
                roborazziOptions = RoborazziOptions(compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0f)),
            )
        }
    }
}
