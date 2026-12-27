package com.pocketagents.scheduler

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Re-arms the schedule alarm after a reboot, an app update or a clock change (R4). Android drops
 * alarms on reboot; the supervisor's schedule mirror survives on disk. A schedule that became due
 * while the phone was off fires at once and runs on the next wake. Runs in `:main` beside the
 * supervisor, which owns the mirror.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action !in ACTIONS) return
        val repository = ScheduleMirrorRepository(context)
        val next = repository.getEarliestNextRun()
        AlarmScheduler(context, repository).arm()
        Log.i(TAG, "SCHEDULE_REARM action=${intent.action} schedules=${repository.size()} nextRun=${next ?: "none"}")
    }

    companion object {
        private const val TAG = "BootReceiver"
        val ACTIONS = setOf(
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
            Intent.ACTION_TIME_CHANGED,
            Intent.ACTION_TIMEZONE_CHANGED,
        )
    }
}
