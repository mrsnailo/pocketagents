package com.pocketagents.unit

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.pocketagents.ui.MemoryPrefs
import com.pocketagents.ui.NoteItem
import com.pocketagents.ui.NotesScreen
import com.pocketagents.ui.NotesUiState
import com.pocketagents.ui.theme.PaTheme
import com.pocketagents.ui.theme.ThemeMode
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class NotesScreenshotTest {

    private val sampleNotes = listOf(
        NoteItem(
            id = "brief",
            title = "Ideal customer: coffee shops with 1–3 locations",
            body = "Coffee shops in Berlin and Hamburg with 1-3 locations, independently operated.",
            tags = listOf("brief", "ideal-customer"),
            source = "agent",
            updatedAt = System.currentTimeMillis() - 2 * 86400000L,
            path = "lead-gen/brief.md",
        ),
        NoteItem(
            id = "targets",
            title = "24 target stores in Berlin and Hamburg",
            body = "Verified owner-operator coffee stores across central districts.",
            tags = listOf("targets", "stores"),
            source = "agent",
            updatedAt = System.currentTimeMillis() - 86400000L,
            path = "lead-gen/targets.md",
        ),
        NoteItem(
            id = "rules",
            title = "Do not email chains; owner-operators only",
            body = "Explicit constraint: skip corporate and franchise operations.",
            tags = listOf("rules", "policy"),
            source = "agent",
            updatedAt = System.currentTimeMillis() - 5 * 86400000L,
            path = "lead-gen/rules.md",
        ),
        NoteItem(
            id = "margin",
            title = "Espresso pod margin is 62% at 24 units",
            body = "Wholesale pricing breakdown for sample pod distribution.",
            tags = listOf("pricing", "margin"),
            source = "summary",
            updatedAt = System.currentTimeMillis() - 3 * 86400000L,
            path = "lead-gen/pricing.md",
        ),
    )

    private fun testPrefs(pinned: Set<String> = setOf("brief", "targets")): MemoryPrefs {
        val prefs = MemoryPrefs.createForTest(null)
        pinned.forEach { prefs.setPinned(it, true) }
        return prefs
    }

    private fun capture(name: String, dark: Boolean, state: NotesUiState, pinned: Set<String> = setOf("brief", "targets")) {
        captureRoboImage(
            filePath = "src/test/screenshots/pa-r6-$name-${if (dark) "dark" else "light"}.png",
            roborazziOptions = RoborazziOptions(
                compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
            ),
        ) {
            PaTheme(mode = if (dark) ThemeMode.DARK else ThemeMode.LIGHT) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    NotesScreen(
                        uiState = state,
                        memoryPrefs = testPrefs(pinned),
                    )
                }
            }
        }
    }

    @Test
    fun memoryDefaultDark() {
        capture(
            name = "memory-default",
            dark = true,
            state = NotesUiState(
                notes = sampleNotes,
                staleNotesCount = 412,
            ),
        )
    }

    @Test
    fun memoryDefaultLight() {
        capture(
            name = "memory-default",
            dark = false,
            state = NotesUiState(
                notes = sampleNotes,
                staleNotesCount = 412,
            ),
        )
    }

    @Test
    fun memorySearchingWithResultsDark() {
        capture(
            name = "memory-search-results",
            dark = true,
            state = NotesUiState(
                notes = sampleNotes,
                query = "target",
            ),
        )
    }

    @Test
    fun memoryNoMatchDark() {
        capture(
            name = "memory-no-match",
            dark = true,
            state = NotesUiState(
                notes = sampleNotes,
                query = "nonexistent phrase",
            ),
        )
    }

    @Test
    fun memoryEditorOpenDark() {
        capture(
            name = "memory-editor",
            dark = true,
            state = NotesUiState(
                notes = sampleNotes,
                isEditorOpen = true,
                editorTitle = "New customer brief",
                editorBody = "Notes regarding specialized espresso pods.",
                editorTags = "coffee, leads",
                editorSource = "agent",
            ),
        )
    }

    @Test
    fun memoryNoteDetailSelectedDark() {
        capture(
            name = "memory-detail",
            dark = true,
            state = NotesUiState(
                notes = sampleNotes,
                openNote = sampleNotes[0],
            ),
        )
    }
}
