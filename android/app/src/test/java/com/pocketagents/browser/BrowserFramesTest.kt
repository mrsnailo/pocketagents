package com.pocketagents.browser

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BrowserFramesTest {

    @Test
    fun `action round-trips including approvalId`() {
        val action = BrowserAction(
            actionId = "a1", action = "navigate", url = "https://example.com",
            timeoutMs = 15_000, approvalId = "ap-1",
        )
        val decoded = BrowserFrames.actionFromJson(BrowserFrames.actionToJson(action))
        assertEquals(action, decoded)
    }

    @Test
    fun `runtime frame without optional fields decodes with safe defaults`() {
        val decoded = BrowserFrames.actionFromJson(JSONObject("""{"actionId":"x","action":"extract","url":null}"""))
        assertEquals("extract", decoded.action)
        assertNull(decoded.url)
        assertNull(decoded.approvalId)
        assertEquals(30_000L, decoded.timeoutMs)
    }

    @Test
    fun `result keeps structured snapshot json`() {
        val snapshot = JSONObject().put("snapshotId", "s1").put("title", "Example")
        val json = BrowserFrames.resultToJson(BrowserResult("a1", true, resultText = "Page: Example", resultJson = snapshot, status = "ok"))
        val decoded = BrowserFrames.resultFromJson(JSONObject(json.toString()))
        assertTrue(decoded.ok)
        assertEquals("Page: Example", decoded.resultText)
        assertEquals("s1", (decoded.resultJson as JSONObject).getString("snapshotId"))
    }

    @Test
    fun `url policy allows https and about blank`() {
        assertEquals(BrowserUrlPolicy.Decision.Allowed, BrowserUrlPolicy.evaluate("https://example.com/path?q=1"))
        assertEquals(BrowserUrlPolicy.Decision.Allowed, BrowserUrlPolicy.evaluate("about:blank"))
    }

    @Test
    fun `url policy blocks plain http unless the owner allowed the host`() {
        assertEquals(BrowserUrlPolicy.Decision.Blocked("HTTP_BLOCKED"), BrowserUrlPolicy.evaluate("http://router.local/"))
        assertEquals(
            BrowserUrlPolicy.Decision.Allowed,
            BrowserUrlPolicy.evaluate("http://Router.Local/admin", setOf("router.local")),
        )
    }

    @Test
    fun `url policy blocks non-web schemes`() {
        for (url in listOf(
            "file:///data/data/com.pocketagents/files/db",
            "content://com.android.contacts/data",
            "intent://scan/#Intent;scheme=zxing;end",
            "javascript:alert(1)",
            "data:text/html,<script>1</script>",
            "market://details?id=x",
        )) {
            val decision = BrowserUrlPolicy.evaluate(url)
            assertFalse("$url should be blocked", decision == BrowserUrlPolicy.Decision.Allowed)
        }
        assertEquals(BrowserUrlPolicy.Decision.Blocked("URL_REQUIRED"), BrowserUrlPolicy.evaluate(null))
    }
}
