package com.pocketagents.ui.home

import org.junit.Assert.assertEquals
import org.junit.Test

class ConversationPreviewTest {
    private fun preview(raw: String) = HomePresentation.conversationPreview(raw)

    @Test fun `plain text passes through`() {
        assertEquals("Found 12 leads in Austin", preview("  Found 12 leads in Austin "))
        assertEquals("{curly} but not json", preview("{curly} but not json"))
        assertEquals("", preview(""))
    }

    @Test fun `cancelled tool result reads Stopped`() {
        assertEquals("Stopped", preview("""{"error":"CANCELLED"}"""))
        assertEquals("Stopped", preview("""{"error":"CHAT_CANCELLED","detail":"x"}"""))
    }

    @Test fun `truncated json never leaks`() {
        assertEquals("Stopped", preview("""{"error":"CANCELLED","partial":"aaaaaaaa"""))
        assertEquals("Tool activity", preview("""{"rows":[1,2,3"""))
        assertEquals("Tool activity", preview("""[{"url":"https://example.com"}]"""))
    }

    @Test fun `other json errors and text bodies are humanised`() {
        assertEquals("Couldn't finish", preview("""{"error":"TIMEOUT"}"""))
        assertEquals("Summary ready", preview("""{"text":"Summary ready"}"""))
        assertEquals("Tool activity", preview("""{"ok":true}"""))
    }
}
