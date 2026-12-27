package com.pocketagents.scheduler

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.pocketagents.supervisor.SupervisorService

/**
 * Broadcast receiver triggered by the schedule alarm. Wakes the supervisor
 * service so it can start the runtime for the due job.
 */
class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (com.pocketagents.supervisor.PauseManager.isPaused) {
            return
        }
        val nextRun = intent.getLongExtra(EXTRA_NEXT_RUN, -1)
        val wake = Intent(context, SupervisorService::class.java).apply {
            action = SupervisorService.ACTION_WAKE
            putExtra(EXTRA_NEXT_RUN, nextRun)
        }
        // The supervisor is a foreground service; an exact alarm may start one from the background.
        try {
            context.startForegroundService(wake)
        } catch (e: Exception) {
            android.util.Log.w("AlarmReceiver", "supervisor start refused: ${e.javaClass.simpleName}")
        }
    }

    companion object {
        const val ACTION_SCHEDULE_TRIGGER = "com.pocketagents.scheduler.TRIGGER"
        const val EXTRA_NEXT_RUN = "extra_next_run"
    }
}
