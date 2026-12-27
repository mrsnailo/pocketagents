package com.pocketagents.supervisor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationActionReceiverTest {

    @Test
    fun `approve action maps to approve decision`() {
        assertEquals("approve", NotificationActionReceiver.decisionForAction(NotificationActionReceiver.ACTION_APPROVE))
    }

    @Test
    fun `reject action maps to reject decision`() {
        assertEquals("reject", NotificationActionReceiver.decisionForAction(NotificationActionReceiver.ACTION_REJECT))
    }

    @Test
    fun `unrelated action is ignored`() {
        assertNull(NotificationActionReceiver.decisionForAction("android.intent.action.VIEW"))
        assertNull(NotificationActionReceiver.decisionForAction(null))
    }

    @Test
    fun `notification id is stable and non-zero`() {
        val first = NotificationActionReceiver.notificationIdFor("approval-42")
        val second = NotificationActionReceiver.notificationIdFor("approval-42")

        assertEquals(first, second)
        assertTrue(first > 0)
        assertNotEquals(first, NotificationActionReceiver.notificationIdFor("approval-43"))
    }

    @Test
    fun `notification extras follow the bridge contract`() {
        assertEquals("extra_event_id", NotificationActionReceiver.EXTRA_EVENT_ID)
        assertEquals("extra_approval_id", NotificationActionReceiver.EXTRA_APPROVAL_ID)
        assertEquals("extra_notification_id", NotificationActionReceiver.EXTRA_NOTIFICATION_ID)
    }
}
