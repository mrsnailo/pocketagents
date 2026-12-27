package com.pocketagents.supervisor

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Handles [Approve]/[Reject] taps on an approval notification.
 *
 * The receiver does no bridge work itself: it forwards the decision to
 * [SupervisorService] (which owns the bridge connection) and dismisses the
 * notification immediately so a double tap cannot resend.
 */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        val decision = decisionForAction(action) ?: return
        val approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID) ?: return
        val eventId = intent.getStringExtra(EXTRA_EVENT_ID)
        val notificationId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, -1)

        val serviceIntent = Intent(context, SupervisorService::class.java).apply {
            this.action = if (decision == "approve") SupervisorService.ACTION_APPROVE else SupervisorService.ACTION_REJECT
            putExtra(SupervisorService.EXTRA_APPROVAL_ID, approvalId)
            putExtra(SupervisorService.EXTRA_EVENT_ID, eventId)
        }
        context.startService(serviceIntent)

        if (notificationId >= 0) {
            (context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)
                ?.cancel(notificationId)
        }
    }

    companion object {
        const val ACTION_APPROVE = "com.pocketagents.supervisor.NOTIFICATION_APPROVE"
        const val ACTION_REJECT = "com.pocketagents.supervisor.NOTIFICATION_REJECT"
        /** Spec-mandated extra name carrying the approval/event correlate id. */
        const val EXTRA_EVENT_ID = "extra_event_id"
        const val EXTRA_APPROVAL_ID = "extra_approval_id"
        const val EXTRA_NOTIFICATION_ID = "extra_notification_id"

        /** Pure action→decision mapping (unit-testable without an Android runtime). */
        fun decisionForAction(action: String?): String? = when (action) {
            ACTION_APPROVE -> "approve"
            ACTION_REJECT -> "reject"
            else -> null
        }

        /** Stable notification id derived from the approval id. */
        fun notificationIdFor(approvalId: String): Int =
            (approvalId.hashCode() and 0x7FFFFFFF).let { if (it == 0) 1 else it }
    }
}
