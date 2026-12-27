package com.pocketagents.scheduler

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent

/**
 * Registers exact wake-up alarms with AlarmManager based on the supervisor's
 * schedule mirror. Only the earliest enabled [nextRun] is armed at a time.
 */
class AlarmScheduler(
    private val context: Context,
    private val repository: ScheduleMirrorRepository
) {
    private val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager

    /** Calculate the earliest nextRun from enabled schedules and (re)arm the alarm. */
    fun arm() {
        val nextRun = repository.getEarliestNextRun()
        if (nextRun == null) {
            cancel()
            return
        }
        armAlarm(nextRun)
    }

    /** (Re)arm the alarm to fire at [nextRun]. */
    fun armAlarm(nextRun: Long) {
        cancel()
        val intent = Intent(context, AlarmReceiver::class.java).apply {
            action = AlarmReceiver.ACTION_SCHEDULE_TRIGGER
            putExtra(AlarmReceiver.EXTRA_NEXT_RUN, nextRun)
        }
        val pendingIntent = PendingIntent.getBroadcast(
            context,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) {
            if (!alarmManager.canScheduleExactAlarms()) {
                alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, nextRun, pendingIntent)
                return
            }
        }
        alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, nextRun, pendingIntent)
    }

    /** Cancel any previously registered schedule alarm. */
    fun cancel() {
        val intent = Intent(context, AlarmReceiver::class.java).apply {
            action = AlarmReceiver.ACTION_SCHEDULE_TRIGGER
        }
        val pendingIntent = PendingIntent.getBroadcast(
            context,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        alarmManager.cancel(pendingIntent)
    }
}
