package com.pocketagents.ui.schedules

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** R6 jobs on the phone: the three modes, stop conditions and notify policy. */
class JobsModelTest {
    private fun job(extra: JSONObject.() -> Unit) = ScheduleJson.schedule(JSONObject().apply {
        put("id", "j1"); put("projectId", "p"); put("agentId", "a"); put("prompt", "Check the order."); put("nextRun", 0L); put("enabled", true)
        extra()
    })

    @Test
    fun `a continuous job parses with its delay, stops and policy`() {
        val s = job { put("mode", "continuous"); put("delayMs", 15 * 60_000L); put("notifyPolicy", "always"); put("maxRuns", 40); put("agentCanEnd", true); put("createdBy", "a"); put("runCount", 6) }
        assertEquals(JobMode.CONTINUOUS, s.mode)
        assertEquals("Keep going: 15 min after each run", ScheduleText.cadenceOf(s))
        assertEquals("When the agent says the goal is reached, or after 40 runs", ScheduleText.stops(s))
        assertEquals(NotifyPolicy.ALWAYS, s.notifyPolicy)
        assertEquals("a", s.createdBy)
    }

    @Test
    fun `schedules from before R6 read as once or recurring with the old notify switch`() {
        val old = job { put("cronExpr", "30 7 * * *"); put("notify", false) }
        assertEquals(JobMode.RECURRING, old.mode)
        assertEquals(NotifyPolicy.NEVER, old.notifyPolicy)
        assertEquals("Only when you turn it off", ScheduleText.stops(old))
        assertEquals(JobMode.ONCE, job { put("runAt", 5L) }.mode)
    }

    @Test
    fun `interval timetables read in plain words`() {
        assertEquals("Every 10 minutes", ScheduleText.cadence(Timing.of("*/10 * * * *", null)))
        assertEquals("Every 2 hours", ScheduleText.cadence(Timing.of("0 */2 * * *", null)))
        assertEquals("Custom (5 4 1 * *)", ScheduleText.cadence(Timing.of("5 4 1 * *", null)))
    }

    @Test
    fun `ended jobs say why`() {
        assertEquals("Finished: the agent reached the goal", ScheduleText.nextLine(job { put("enabled", false); put("endedReason", "done") }))
        assertEquals("Finished after 40 runs", ScheduleText.nextLine(job { put("enabled", false); put("endedReason", "max_runs"); put("runCount", 40) }))
        assertEquals("Stopped", ScheduleText.nextLine(job { put("enabled", false); put("endedReason", "stopped") }))
    }

    @Test
    fun `a keep-going draft sends its delay and refuses less than five minutes`() {
        val draft = ScheduleDraft(agentId = "a", title = "Watch", prompt = "Check.", timing = Timing(Repeat.DAILY), mode = JobMode.CONTINUOUS,
            delayMinutes = 15, notifyPolicy = NotifyPolicy.CHANGES, maxRuns = 40, agentCanEnd = true)
        val json = draft.toJson()
        assertEquals("continuous", json.getString("mode"))
        assertEquals(15 * 60_000L, json.getLong("delayMs"))
        assertTrue(json.isNull("cronExpr"))
        assertTrue(json.isNull("runAt"))
        assertEquals(40, json.getInt("maxRuns"))
        assertTrue(json.getBoolean("agentCanEnd"))
        assertEquals("changes", json.getString("notifyPolicy"))
        assertNull(draft.problem())
        assertEquals("Wait at least 5 minutes between runs", draft.copy(delayMinutes = 2).problem())
    }

    @Test
    fun `a once draft drops stop conditions and policy never turns notify off`() {
        val at = System.currentTimeMillis() + 3_600_000L
        val json = ScheduleDraft(agentId = "a", title = "", prompt = "x", timing = Timing(Repeat.ONCE, onceAt = at), mode = JobMode.ONCE,
            maxRuns = 3, agentCanEnd = true, notifyPolicy = NotifyPolicy.NEVER).toJson()
        assertEquals(at, json.getLong("runAt"))
        assertTrue(json.isNull("maxRuns"))
        assertFalse(json.getBoolean("agentCanEnd"))
        assertFalse(json.getBoolean("notify"))
    }
}
