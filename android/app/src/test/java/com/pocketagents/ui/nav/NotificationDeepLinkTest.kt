package com.pocketagents.ui.nav

import com.pocketagents.supervisor.DeepLinks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** R4: links that notifications open round-trip through the parser. */
class NotificationDeepLinkTest {
    @Test
    fun `chat, asks and schedules links round-trip`() {
        assertEquals(
            NotificationDeepLink.Target.Chat("proj 1", "agent/1", "sess&1"),
            NotificationDeepLink.parse(DeepLinks.chat("proj 1", "agent/1", "sess&1")),
        )
        assertEquals(NotificationDeepLink.Target.Asks("ap-1"), NotificationDeepLink.parse(DeepLinks.asks("ap-1")))
        assertEquals(NotificationDeepLink.Target.Schedules, NotificationDeepLink.parse(DeepLinks.schedules()))
        assertEquals(NotificationDeepLink.Target.NewTask, NotificationDeepLink.parse(DeepLinks.newTask()))
    }

    @Test
    fun `other links are ignored`() {
        assertNull(NotificationDeepLink.parse("pocketagents://chat?project=p&agent=a"))
        assertNull(NotificationDeepLink.parse("pocketagents://mcp/oauth/callback?code=x"))
        assertNull(NotificationDeepLink.parse("https://chat?agent=a&session=s"))
        assertNull(NotificationDeepLink.parse(null))
    }

    @Test
    fun `an offered target is taken once`() {
        NotificationDeepLink.offer(NotificationDeepLink.Target.Schedules)
        assertEquals(NotificationDeepLink.Target.Schedules, NotificationDeepLink.take())
        assertNull(NotificationDeepLink.take())
    }
}
