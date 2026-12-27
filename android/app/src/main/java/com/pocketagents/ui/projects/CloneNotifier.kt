package com.pocketagents.ui.projects

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import com.pocketagents.MainActivity
import com.pocketagents.R

/**
 * Progress notification for background clones (one per job, updated in place,
 * dismissed when the clone finishes or fails — the result is announced once).
 */
class CloneNotifier(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val lastPercent = mutableMapOf<String, Int>()

    init {
        manager?.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Repository downloads", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Progress of git clones running in the background"
                setShowBadge(false)
            },
        )
    }

    private fun allowed(): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    fun progress(job: CloneJob) {
        val manager = manager ?: return
        if (!allowed()) return
        val id = NOTIFICATION_BASE + (job.jobId.hashCode() and 0xffff)
        val contentIntent = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentIntent(contentIntent)
            .setOnlyAlertOnce(true)
        when (job.state) {
            "running" -> {
                // Updates are throttled to whole-percent changes.
                if (lastPercent[job.jobId] == job.overallPercent) return
                lastPercent[job.jobId] = job.overallPercent
                val detail = buildString {
                    append(ProjectsFormat.phaseLabel(job.phase))
                    if (job.receivedBytes > 0) append(" · ").append(ProjectsFormat.bytes(job.receivedBytes))
                }
                manager.notify(
                    id,
                    builder.setContentTitle("Cloning ${job.name}")
                        .setContentText(detail)
                        .setProgress(100, job.overallPercent, job.overallPercent == 0)
                        .setOngoing(true)
                        .build(),
                )
            }
            "done" -> {
                lastPercent.remove(job.jobId)
                manager.notify(id, builder.setContentTitle("Cloned ${job.name}").setContentText("Ready to use in Projects").setAutoCancel(true).build())
            }
            else -> {
                lastPercent.remove(job.jobId)
                if (job.state == "cancelled") {
                    manager.cancel(id)
                } else {
                    manager.notify(
                        id,
                        builder.setContentTitle("Clone failed: ${job.name}")
                            .setContentText(ProjectsFormat.cloneError(job.errorCode, job.error))
                            .setAutoCancel(true)
                            .build(),
                    )
                }
            }
        }
    }

    companion object {
        const val CHANNEL_ID = "pocketagents_git_clone"
        private const val NOTIFICATION_BASE = 0x6170_0000
    }
}
