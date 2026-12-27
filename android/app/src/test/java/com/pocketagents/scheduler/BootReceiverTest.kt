package com.pocketagents.scheduler

import android.app.AlarmManager
import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** R4: after a reboot the schedule alarm is armed again from the persisted mirror. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class BootReceiverTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val alarms get() = shadowOf(context.getSystemService(AlarmManager::class.java))

    @Test
    fun `boot re-arms the earliest enabled schedule`() {
        val repo = ScheduleMirrorRepository(context)
        repo.upsertSync(listOf(
            ScheduleMirror("late", "p", "a", nextRun = 9_000_000_000_000, enabled = true),
            ScheduleMirror("soon", "p", "a", nextRun = 8_000_000_000_000, enabled = true),
            ScheduleMirror("off", "p", "a", nextRun = 7_000_000_000_000, enabled = false),
        ))
        assertNull(alarms.nextScheduledAlarm)
        BootReceiver().onReceive(context, Intent(Intent.ACTION_BOOT_COMPLETED))
        val alarm = alarms.nextScheduledAlarm
        assertNotNull(alarm)
        assertEquals(8_000_000_000_000, alarm!!.triggerAtTime)
    }

    @Test
    fun `other broadcasts are ignored`() {
        ScheduleMirrorRepository(context).upsertSync(listOf(ScheduleMirror("x", "p", "a", 8_000_000_000_000, true)))
        BootReceiver().onReceive(context, Intent(Intent.ACTION_SCREEN_ON))
        assertNull(alarms.nextScheduledAlarm)
    }
}
