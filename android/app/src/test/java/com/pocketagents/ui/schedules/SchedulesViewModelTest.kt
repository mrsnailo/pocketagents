package com.pocketagents.ui.schedules

import com.pocketagents.ui.FakeTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** R4 Schedules: timing presets, drafts and the bridge-backed state. */
class SchedulesViewModelTest {
    @Test
    fun `repeat presets round-trip through cron`() {
        assertEquals(Timing(Repeat.DAILY, 7, 30), Timing.of("30 7 * * *", null))
        assertEquals(Timing(Repeat.WEEKDAYS, 9, 5), Timing.of("5 9 * * 1-5", null))
        assertEquals(Timing(Repeat.HOURLY, minute = 15), Timing.of("15 * * * *", null))
        assertEquals(Timing(Repeat.ONCE, onceAt = 42L), Timing.of(null, 42L))
        val custom = Timing.of("*/10 8-18 * * *", null)
        assertEquals(Repeat.CUSTOM, custom.repeat)
        assertEquals("*/10 8-18 * * *", custom.cronExpr())
        assertEquals("30 7 * * *", Timing(Repeat.DAILY, 7, 30).cronExpr())
        assertEquals("0 9 * * 1-5", Timing(Repeat.WEEKDAYS, 9, 0).cronExpr())
        assertNull(Timing(Repeat.ONCE, onceAt = 1L).cronExpr())
        assertEquals("Every day 07:30", ScheduleText.cadence(Timing(Repeat.DAILY, 7, 30)))
        assertEquals("Every hour at :15", ScheduleText.cadence(Timing(Repeat.HOURLY, minute = 15)))
    }

    @Test
    fun `a draft needs an agent, a task and a future time, and never pre-authorises`() {
        val ok = ScheduleDraft(agentId = "a", title = "", prompt = "Brief me.\nMore.", timing = Timing(Repeat.DAILY, 7, 30), alwaysDeny = true)
        assertNull(ok.problem())
        assertEquals("Pick an agent", ok.copy(agentId = "").problem())
        assertEquals("Say what the agent should do", ok.copy(prompt = "  ").problem())
        assertEquals("Pick a time in the future", ok.copy(timing = Timing(Repeat.ONCE, onceAt = 1L)).problem(now = 10L))
        val json = ok.toJson()
        assertEquals("Brief me.", json.getString("title"))
        assertEquals("30 7 * * *", json.getString("cronExpr"))
        assertEquals("auto_reject", json.getString("wakePolicy"))
        assertTrue(json.isNull("preauthJson"))
        assertTrue(json.isNull("runAt"))
    }

    private fun scheduleJson(id: String, status: String? = null) = JSONObject()
        .put("id", id).put("projectId", "p").put("agentId", "a").put("title", "T $id").put("prompt", "Do $id")
        .put("cronExpr", "0 9 * * *").put("runAt", JSONObject.NULL).put("nextRun", 100).put("enabled", true)
        .put("notify", false).put("wakePolicy", "wake_and_ask").put("sessionId", "s-$id").put("lastStatus", status ?: JSONObject.NULL)

    private fun runJson(id: String, scheduleId: String, startedAt: Long, status: String = "completed") = JSONObject()
        .put("id", id).put("scheduleId", scheduleId).put("sessionId", "s").put("agentId", "a").put("trigger", "alarm")
        .put("status", status).put("summary", "ok").put("approvalsAsked", 1).put("approvalsDenied", 1)
        .put("notified", true).put("startedAt", startedAt).put("finishedAt", JSONObject.NULL)

    @Test
    fun `sync, runs and live run updates fill the state`() {
        val transport = FakeTransport()
        val vm = SchedulesViewModel.createForTest(transport)
        vm.connect()
        assertEquals(listOf("schedule.sync", "schedule.runs"), transport.sent.map { it.type })

        vm.handle("schedule.sync", JSONObject()
            .put("schedules", JSONArray().put(scheduleJson("s1")))
            .put("templates", JSONArray().put(JSONObject().put("id", "daily_briefing").put("title", "Daily briefing")
                .put("description", "d").put("prompt", "p").put("cronExpr", "30 7 * * *").put("notify", true))))
        val s = vm.state.value
        assertEquals("T s1", s.schedules.single().displayName)
        assertEquals(false, s.schedules.single().notify)
        assertEquals("daily_briefing", s.templates.single().id)

        vm.handle("schedule.runs", JSONObject().put("scheduleId", JSONObject.NULL).put("runs", JSONArray().put(runJson("r1", "s1", 10))))
        assertEquals(listOf("r1"), vm.state.value.recentRuns.map { it.id })
        vm.loadRuns("s1")
        assertEquals("s1", transport.last("schedule.runs")!!.payload.getString("scheduleId"))
        vm.handle("schedule.runs", JSONObject().put("scheduleId", "s1").put("runs", JSONArray().put(runJson("r1", "s1", 10))))

        vm.handle("schedule.run", runJson("r2", "s1", 20, status = "running"))
        assertEquals(listOf("r2", "r1"), vm.state.value.recentRuns.map { it.id })
        assertEquals(listOf("r2", "r1"), vm.state.value.runsBySchedule["s1"]!!.map { it.id })
        vm.handle("schedule.run", runJson("r2", "s1", 20, status = "silent"))
        assertEquals("silent", vm.state.value.runsBySchedule["s1"]!!.first().status)
        assertEquals(1, vm.state.value.recentRuns.first().approvalsDenied)
    }

    @Test
    fun `actions send the runtime's schedule frames`() {
        val transport = FakeTransport()
        val vm = SchedulesViewModel.createForTest(transport)
        vm.connect()
        vm.handle("schedule.sync", JSONObject().put("schedules", JSONArray().put(scheduleJson("s1"))))
        vm.setEnabled("s1", false)
        assertEquals("pause", transport.last("schedule.update")!!.payload.getString("action"))
        assertEquals(false, vm.state.value.schedules.single().enabled)
        vm.runNow("s1")
        assertEquals("run_now", transport.last("schedule.update")!!.payload.getString("action"))
        vm.save(ScheduleDraft(id = "s1", agentId = "a", title = "T", prompt = "P", timing = Timing(Repeat.HOURLY)))
        val saved = transport.last("schedule.update")!!.payload
        assertEquals("update", saved.getString("action"))
        assertEquals("0 * * * *", saved.getJSONObject("schedule").getString("cronExpr"))
        vm.delete("s1")
        assertEquals("delete", transport.last("schedule.update")!!.payload.getString("action"))
        assertTrue(vm.state.value.schedules.isEmpty())
        vm.handle("schedule.updated", scheduleJson("s9"))
        assertNotNull(vm.state.value.schedules.firstOrNull { it.id == "s9" })
    }
}
