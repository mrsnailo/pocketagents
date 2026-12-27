package com.pocketagents.supervisor

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** R4: what keeps the phone awake for unattended work, and when "Agent replied" is posted. */
class BackgroundWorkTest {
    private fun turn(kind: String = "schedule", name: String? = "Research Scout") =
        RunningTurn("s1", "a1", kind, 1L, name)

    @Test
    fun `an alarm holds until the runtime says nothing is due or a run takes over`() {
        val work = BackgroundWork()
        assertFalse(work.busy(0))
        work.onAlarmWake(now = 1_000)
        assertTrue(work.busy(1_000 + 60_000))
        assertFalse("bounded", work.busy(1_000 + BackgroundWork.ALARM_HOLD_MS + 1))
        work.onDispatched(0)
        assertFalse(work.busy(2_000))

        work.onAlarmWake(now = 3_000)
        work.onDispatched(1)
        assertTrue("runs are starting", work.busy(3_000))
        work.onActivity(listOf(turn()))
        assertTrue(work.busy(3_000 + BackgroundWork.ALARM_HOLD_MS + 1))
        work.onActivity(emptyList())
        assertFalse("the run took over from the hold, and ended", work.busy(3_001))
    }

    @Test
    fun `stopping the runtime ends all work`() {
        val work = BackgroundWork()
        work.onAlarmWake(0)
        work.onActivity(listOf(turn()))
        work.onRuntimeStopped()
        assertFalse(work.busy(1))
    }

    @Test
    fun `foreground label names the agent and the kind of work`() {
        val work = BackgroundWork()
        assertEquals("Starting a scheduled run", work.label())
        work.onActivity(listOf(turn()))
        assertEquals("Research Scout is running a job", work.label())
        work.onActivity(listOf(turn(kind = "chat", name = null), turn()))
        assertEquals("An agent is working (+1 more)", work.label())
    }

    @Test
    fun `turns activity payload is parsed`() {
        val payload = JSONObject().put("active", 1).put("turns", JSONArray().put(
            JSONObject().put("sessionId", "s9").put("agentId", "a9").put("kind", "resume").put("startedAt", 42).put("agentName", "Lead Gen"),
        ).put(JSONObject().put("agentId", "no-session")))
        assertEquals(listOf(RunningTurn("s9", "a9", "resume", 42, "Lead Gen")), BackgroundWork.parseActivity(payload))
    }

    private fun finished(vararg pairs: Pair<String, Any>) = JSONObject().apply {
        put("sessionId", "sess-1"); put("agentId", "agent-1"); put("agentName", "Research Scout")
        put("projectId", "proj-1"); put("kind", "chat"); put("status", "completed"); put("notify", true)
        put("preview", "Here is the memo.")
        pairs.forEach { (k, v) -> put(k, v) }
    }

    @Test
    fun `agent replied is posted unless the owner reads that chat`() {
        val away = ReplyNotices.from(finished(), UiPresence(resumed = false))
        assertNotNull(away)
        assertEquals("Research Scout replied", away!!.title)
        assertEquals("Here is the memo.", away.text)
        assertEquals("pocketagents://chat?project=proj-1&agent=agent-1&session=sess-1", away.deepLink)
        assertNull(ReplyNotices.from(finished(), UiPresence(true, "chat", "agent-1", "sess-1")))
        assertNotNull("another chat is open", ReplyNotices.from(finished(), UiPresence(true, "chat", "agent-1", "sess-2")))
        assertNotNull(ReplyNotices.from(finished(), UiPresence(true, "home")))
    }

    @Test
    fun `silent, stopped and quiet turns post nothing, failures and schedules say so`() {
        val away = UiPresence()
        assertNull(ReplyNotices.from(finished("notify" to false), away))
        assertNull(ReplyNotices.from(finished("status" to "stopped"), away))
        assertEquals("Research Scout couldn't finish", ReplyNotices.from(finished("status" to "failed"), away)!!.title)
        val run = ReplyNotices.from(finished("kind" to "schedule", "scheduleTitle" to "Daily briefing"), away)!!
        assertEquals("Daily briefing", run.title)
        assertEquals("Daily briefing: run failed", ReplyNotices.from(finished("kind" to "schedule", "scheduleTitle" to "Daily briefing", "status" to "failed"), away)!!.title)
        assertEquals("one notification per chat", ReplyNotices.notificationId("sess-1"), run.id)
    }

    @Test
    fun `approval notifications follow the owner's screen from the UI process`() {
        assertTrue(UiPresence(resumed = false).shouldNotifyApproval("a", "s"))
        assertFalse(UiPresence(true, "asks").shouldNotifyApproval("a", "s"))
        assertFalse(UiPresence(true, "chat", "a", "s").shouldNotifyApproval("a", "s"))
        assertTrue(UiPresence(true, "chat", "a", "other").shouldNotifyApproval("a", "s"))
        assertTrue(UiPresence(true, "chat", "b", "s").shouldNotifyApproval("a", "s"))
    }
}
