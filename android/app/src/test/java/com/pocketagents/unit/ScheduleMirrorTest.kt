package com.pocketagents.unit

import com.pocketagents.scheduler.ScheduleMirror
import com.pocketagents.scheduler.ScheduleMirrorRepository
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScheduleMirrorTest {

    @Test
    fun `mirror upsert stores and replaces entries`() {
        val repo = ScheduleMirrorRepository()
        repo.upsertSync(
            listOf(
                ScheduleMirror("s1", "p1", "a1", 1000, true),
                ScheduleMirror("s2", "p1", "a2", 2000, false)
            )
        )
        assertEquals(2, repo.size())
        assertEquals(1000L, repo.getEarliestNextRun())

        // Upsert replaces s1
        repo.upsertSync(ScheduleMirror("s1", "p1", "a1", 500, true))
        assertEquals(500L, repo.getEarliestNextRun())
        assertEquals(2, repo.size())
    }

    @Test
    fun `getEarliestNextRun considers enabled schedules only`() {
        val repo = ScheduleMirrorRepository()
        repo.upsertSync(
            listOf(
                ScheduleMirror("s1", "p1", "a1", 1000, true),
                ScheduleMirror("s2", "p1", "a2", 500, false),
                ScheduleMirror("s3", "p1", "a3", 2000, true)
            )
        )
        // s2 (500) is disabled, so earliest enabled is s1 (1000)
        assertEquals(1000L, repo.getEarliestNextRun())
        assertEquals(1000L, repo.getEarliestNextRun(enabledOnly = true))
    }

    @Test
    fun `getEarliestNextRun returns null when no enabled schedules`() {
        val repo = ScheduleMirrorRepository()
        repo.upsertSync(
            listOf(
                ScheduleMirror("s1", "p1", "a1", 1000, false),
                ScheduleMirror("s2", "p1", "a2", 2000, false)
            )
        )
        assertNull(repo.getEarliestNextRun())
        assertNull(repo.getEarliestNextRun(enabledOnly = true))
        // including disabled still has entries but no earliest meaningful; with enabledOnly=false returns min of all
        assertEquals(1000L, repo.getEarliestNextRun(enabledOnly = false))
    }

    @Test
    fun `delete removes entry`() {
        val repo = ScheduleMirrorRepository()
        repo.upsertSync(ScheduleMirror("s1", "p1", "a1", 1000, true))
        assertTrue(repo.delete("s1"))
        assertEquals(0, repo.size())
        assertNull(repo.getEarliestNextRun())
        assertFalse(repo.delete("missing"))
    }

    // ---- wake policy & toggle ----

    @Test
    fun `toggleEnabled flips enabled state`() {
        val repo = ScheduleMirrorRepository()
        repo.upsertSync(ScheduleMirror("s1", "p1", "a1", 1000, true, "wake_and_ask"))

        val updated = repo.toggleEnabled("s1")
        assertNotNull(updated)
        assertFalse(updated!!.enabled)
        assertTrue(repo.getAll().single().enabled == false)

        // toggle back
        val updatedAgain = repo.toggleEnabled("s1")
        assertNotNull(updatedAgain)
        assertTrue(updatedAgain!!.enabled)
    }

    @Test
    fun `toggleEnabled on unknown id returns null`() {
        val repo = ScheduleMirrorRepository()
        assertNull(repo.toggleEnabled("missing"))
    }

    @Test
    fun `setWakePolicy updates policy`() {
        val repo = ScheduleMirrorRepository()
        repo.upsertSync(ScheduleMirror("s1", "p1", "a1", 1000, true, "wake_and_ask"))

        val updated = repo.setWakePolicy("s1", "scoped_preauth")
        assertNotNull(updated)
        assertEquals("scoped_preauth", updated!!.wakePolicy)
        assertEquals("scoped_preauth", repo.getAll().single().wakePolicy)
    }

    @Test
    fun `setWakePolicy on unknown id returns null`() {
        val repo = ScheduleMirrorRepository()
        assertNull(repo.setWakePolicy("missing", "auto_reject"))
    }

    @Test
    fun `createLocal adds entry with all fields`() {
        val repo = ScheduleMirrorRepository()
        val created = repo.createLocal("s-new", "proj", "agent-1", 5000, false, "auto_reject")

        assertEquals("s-new", created.id)
        assertEquals("proj", created.projectId)
        assertEquals("agent-1", created.agentId)
        assertEquals(5000L, created.nextRun)
        assertFalse(created.enabled)
        assertEquals("auto_reject", created.wakePolicy)

        assertEquals(1, repo.size())
        assertEquals(created, repo.getAll().single())
    }

    @Test
    fun `default wakePolicy is wake_and_ask`() {
        val mirror = ScheduleMirror("s1", "p1", "a1", 1000, true)
        assertEquals("wake_and_ask", mirror.wakePolicy)
    }
}
