package com.pocketagents.browser

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class OwnerBrowserTest {
    @Test
    fun `address bar keeps https, adds it to hosts, searches text and refuses other schemes`() {
        assertEquals("https://linkedin.com/login", OwnerBrowser.resolve(" https://linkedin.com/login "))
        assertEquals("https://reddit.com", OwnerBrowser.resolve("reddit.com"))
        assertEquals("https://www.google.com/search?q=fiverr+login", OwnerBrowser.resolve("fiverr login"))
        assertNull(OwnerBrowser.resolve("http://example.com"))
        assertNull(OwnerBrowser.resolve("file:///sdcard/x.html"))
        assertNull(OwnerBrowser.resolve("   "))
        assertTrue(OwnerBrowser.allowed("https://x.com/home"))
        assertFalse(OwnerBrowser.allowed("intent://scan/#Intent;end"))
        assertFalse(OwnerBrowser.allowed("javascript:alert(1)"))
    }
}
