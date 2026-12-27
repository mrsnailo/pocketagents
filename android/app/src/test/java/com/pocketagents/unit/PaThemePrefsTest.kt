package com.pocketagents.unit

import com.pocketagents.ui.theme.PaDefaultAccent
import com.pocketagents.ui.theme.ThemeMode
import com.pocketagents.ui.theme.ThemePrefs
import com.pocketagents.ui.theme.ThemePrefsStore
import org.junit.Assert.assertEquals
import org.junit.Test

class PaThemePrefsTest {

    @Test
    fun `sanitized falls back to defaults for unknown accent`() {
        val prefs = ThemePrefs(accentId = "neon", mode = ThemeMode.DARK).sanitized()
        assertEquals(PaDefaultAccent, prefs.accentId)
        assertEquals(ThemeMode.DARK, prefs.mode)
    }

    @Test
    fun `sanitized keeps every shipped accent id`() {
        for (accent in listOf("spruce", "ocean", "moss", "rose", "iris", "slate")) {
            assertEquals(accent, ThemePrefs(accentId = accent).sanitized().accentId)
        }
    }

    @Test
    fun `store round trip persists accent and mode`() {
        val store = ThemePrefsStore(prefs = null)
        store.save(ThemePrefs(accentId = "iris", mode = ThemeMode.LIGHT))
        assertEquals(ThemePrefs(accentId = "iris", mode = ThemeMode.LIGHT), store.load())
    }

    @Test
    fun `save sanitizes the stored value at write time`() {
        val store = ThemePrefsStore(prefs = null)
        store.save(ThemePrefs(accentId = "moss"))
        assertEquals("moss", store.load().accentId)
        store.save(ThemePrefs(accentId = "rose"))
        assertEquals("rose", store.load().accentId)
        store.save(ThemePrefs(accentId = "not-real"))
        assertEquals(PaDefaultAccent, store.load().accentId)
    }
}

class PaThemeJsonTest {

    @Test
    fun `fromJson tolerates garbage and empty strings`() {
        for (bad in listOf(null, "", "not json", "{\"accentId\":42}", "[]")) {
            assertEquals(ThemePrefs(), ThemePrefs.fromJson(bad))
        }
    }

    @Test
    fun `fromJson restores stored prefs`() {
        val json = "{\"accentId\":\"ocean\",\"mode\":\"DARK\"}"
        val prefs = ThemePrefs.fromJson(json)
        assertEquals("ocean", prefs.accentId)
        assertEquals(ThemeMode.DARK, prefs.mode)
    }
}