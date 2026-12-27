package com.pocketagents.unit

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.ui.theme.PaAccentSchemes
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.PaType
import com.pocketagents.ui.theme.ThemeMode
import org.junit.Rule
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Test
import org.junit.runner.RunWith
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import com.github.takahirom.roborazzi.RoborazziOptions

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PaThemeSwatchScreenshotTest {

    @get:Rule val compose = createComposeRule()

    private fun capture(name: String, accent: String?, mode: ThemeMode) {
        compose.setContent {
            if (accent == null) AllAccentsSwatchPreview(mode) else PaThemeSwatchPreview(accent, mode)
        }
        val label = "${accent ?: "spruce"} (${mode.name.lowercase()})"
        compose.onNodeWithText(label).assertExists()
        compose.waitForIdle()
        compose.onRoot().captureRoboImage(
            filePath = "src/test/screenshots/com.pocketagents.unit.PaThemeSwatchScreenshotTest.$name.png",
            roborazziOptions = RoborazziOptions(recordOptions = RoborazziOptions.RecordOptions(resizeScale = 1.0)),
        )
    }

    @Test fun `spruce light theme swatch screenshot`() = capture("spruce light theme swatch screenshot", "spruce", ThemeMode.LIGHT)
    @Test fun `spruce dark theme swatch screenshot`() = capture("spruce dark theme swatch screenshot", "spruce", ThemeMode.DARK)
    @Test fun `all accents light theme swatch screenshot`() = capture("all accents light theme swatch screenshot", null, ThemeMode.LIGHT)
    @Test fun `all accents dark theme swatch screenshot`() = capture("all accents dark theme swatch screenshot", null, ThemeMode.DARK)

}

@Composable
fun PaThemeSwatchPreview(
    accentName: String,
    themeMode: ThemeMode
) {
    PaTheme(
        accentId = accentName,
        mode = themeMode,
        typography = PaType
    ) {
        SwatchContent(accentName = accentName, themeMode = themeMode)
    }
}

@Composable
fun AllAccentsSwatchPreview(themeMode: ThemeMode) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        for (accentName in PaAccentSchemes.keys) {
            PaTheme(
                accentId = accentName,
                mode = themeMode,
                typography = PaType
            ) {
                SwatchContent(accentName = accentName, themeMode = themeMode)
            }
        }
    }
}

@Composable
fun SwatchContent(
    accentName: String,
    themeMode: ThemeMode
) {
    val colors = MaterialTheme.colorScheme

    Card(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        elevation = androidx.compose.material3.CardDefaults.cardElevation(defaultElevation = 4.dp)
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Text(
                text = "$accentName (${themeMode.name.lowercase()})",
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
                color = colors.onSurface
            )
            Spacer(modifier = Modifier.padding(top = 12.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                ColorSwatch("Primary", colors.primary, colors.onPrimary)
                ColorSwatch("Secondary", colors.secondary, colors.onSecondary)
                ColorSwatch("Tertiary", colors.tertiary, colors.onTertiary)
                ColorSwatch("Surface", colors.surface, colors.onSurface)
                ColorSwatch("Error", colors.error, colors.onError)
            }

            Spacer(modifier = Modifier.padding(top = 12.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                ColorSwatch("Outline", colors.outline, colors.onSurface)
                ColorSwatch("SurfaceVariant", colors.surfaceVariant, colors.onSurfaceVariant)
                ColorSwatch("InverseSurface", colors.inverseSurface, colors.inverseOnSurface)
            }
        }
    }
}

@Composable
fun ColorSwatch(label: String, color: Color, onColor: Color) {
    Column(modifier = Modifier.size(64.dp, 80.dp)) {
        Canvas(modifier = Modifier
            .fillMaxWidth()
            .size(64.dp, 64.dp)
        ) {
            drawRect(color = color)
        }
        Text(
            text = label,
            fontSize = 10.sp,
            color = onColor.copy(alpha = 0.8f),
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp)
        )
    }
}