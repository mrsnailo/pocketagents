package com.pocketagents.assist

import android.content.ComponentName
import android.content.pm.PackageManager
import androidx.test.core.app.ApplicationProvider
import com.pocketagents.ui.assist.WritingAssistSettingsState
import com.pocketagents.ui.assist.changedWords
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class WritingAssistTest {
    private val context = ApplicationProvider.getApplicationContext<android.app.Application>()

    @Test
    fun `spelling highlights ignore case and punctuation`() {
        val marks = changedWords("hey can u send me teh report by tmrw", "Hey, can you send me the report by tomorrow?")
        // "you", "the", "tomorrow?" changed; "Hey," and the rest did not.
        assertEquals(setOf(2, 5, 8), marks)
    }

    @Test
    fun `off by default, menu entry follows the switches, password managers hidden`() {
        val prefs = WritingAssistPrefs(context)
        assertFalse(prefs.enabled)
        assertFalse(prefs.buttonAllowedIn("com.example.chat"))
        val alias = ComponentName(context, WritingAssistPrefs.MENU_ALIAS)
        prefs.enabled = true
        assertEquals(PackageManager.COMPONENT_ENABLED_STATE_ENABLED, context.packageManager.getComponentEnabledSetting(alias))
        prefs.menu = false
        assertEquals(PackageManager.COMPONENT_ENABLED_STATE_DISABLED, context.packageManager.getComponentEnabledSetting(alias))
        prefs.bubble = true
        assertTrue(prefs.buttonAllowedIn("com.example.chat"))
        assertFalse(prefs.buttonAllowedIn("com.x8bit.bitwarden"))
        prefs.hide("com.example.chat")
        assertFalse(prefs.buttonAllowedIn("com.example.chat"))
        prefs.setHidden("com.example.chat", false)
        assertTrue(prefs.buttonAllowedIn("com.example.chat"))
    }

    @Test
    fun `seen apps keep the newest first without duplicates`() {
        val prefs = WritingAssistPrefs(context)
        prefs.noteSeen("a"); prefs.noteSeen("b"); prefs.noteSeen("a")
        assertEquals(listOf("a", "b"), prefs.seenPackages)
    }

    @Test
    fun `model ids round-trip from the stored assist model`() {
        assertEquals("group:@fast", WritingAssistSettingsState.idOf(JSONObject().put("group", "@fast")))
        assertEquals("kilo:nano:free", WritingAssistSettingsState.idOf(JSONObject().put("provider", "kilo").put("model", "nano:free")))
    }

    @Test
    fun `sensitive hints match whole words only`() {
        val hidden = listOf("PIN", "Enter PIN", "otp_code", "Password", "card number", "com.bank:id/cvv", "Verification code", "IBAN")
        val shown = listOf("Shipping address", "Your opinion", "Message", "Search", "Spinner notes")
        hidden.forEach { assertTrue(it, WritingAssistService.SENSITIVE_HINT.containsMatchIn(it)) }
        shown.forEach { assertFalse(it, WritingAssistService.SENSITIVE_HINT.containsMatchIn(it)) }
    }
}
