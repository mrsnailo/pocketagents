package com.pocketagents.ui.usage

import com.pocketagents.ui.FakeTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class UsageViewModelTest {
    private fun fixture(): Pair<UsageViewModel, FakeTransport> {
        val transport = FakeTransport()
        val vm = UsageViewModel.createForTest(transport)
        vm.connect()
        return vm to transport
    }
    private fun summary(group: String, value: Int) = JSONObject().put("summary", JSONObject()
        .put("groupBy", group).put("totals", JSONObject().put("calls", value).put("turns", 1).put("inputTokens", value))
        .put("previousTotals", JSONObject()).put("series", JSONArray().put(JSONObject().put("bucket", "2026-11-10T00").put("inputTokens", value)))
        .put("breakdown", JSONArray().put(JSONObject().put("key", "agent-a").put("inputTokens", value))))

    @Test fun `ranges use catalog strings and fresh query ignores old responses`() {
        val (vm, t) = fixture()
        try {
            assertEquals("7d", t.last("usage.query")!!.payload.getString("range"))
            val old = t.sent.first { it.type == "usage.query" }.payload.getString("queryId")
            for (segment in UsageSegment.entries) {
                vm.setSegment(segment)
                assertEquals(if (segment == UsageSegment.TODAY) "today" else "${segment.days}d", t.last("usage.query")!!.payload.getString("range"))
            }
            t.emit("usage.summary", summary("day", 999).put("queryId", old))
            assertTrue(vm.uiState.kpiMetrics.isEmpty())
        } finally { vm.disconnect() }
    }

    @Test fun `summary responses only update the requested section`() {
        val (vm, t) = fixture()
        try {
            val queries = t.sent.filter { it.type == "usage.query" }.associate { it.payload.getString("groupBy") to it.payload.getString("queryId") }
            t.emit("usage.summary", summary("hour", 100).put("queryId", queries.getValue("hour")))
            val bars = vm.uiState.trendBars
            t.emit("usage.summary", summary("agent", 200).put("queryId", queries.getValue("agent")))
            assertEquals(bars, vm.uiState.trendBars)
            assertTrue(vm.uiState.kpiMetrics.isEmpty())
            val rows = vm.uiState.breakdownRows
            t.emit("usage.summary", summary("day", 300).put("queryId", queries.getValue("day")))
            assertEquals(rows, vm.uiState.breakdownRows)
            assertEquals(bars, vm.uiState.trendBars)
            assertEquals("300", vm.uiState.kpiMetrics.first().value)
        } finally { vm.disconnect() }
    }

    @Test fun `pagination replaces fresh pages and appends the final cursorless page`() {
        val (vm, t) = fixture()
        fun page(turn: String, cursor: String?) {
            val payload = JSONObject().put("queryId", t.last("usage.turns")!!.payload.getString("queryId"))
                .put("rows", JSONArray().put(JSONObject().put("turnId", turn).put("agentId", "agent-a")))
            payload.put("nextCursor", cursor ?: JSONObject.NULL)
            t.emit("usage.turns", payload)
        }
        try {
            val summaryId = t.sent.first { it.type == "usage.query" && it.payload.getString("groupBy") == "day" }.payload.getString("queryId")
            t.emit("usage.summary", summary("day", 1).put("queryId", summaryId))
            page("a", "next")
            vm.loadMoreActivity()
            page("b", null)
            assertEquals(listOf("a", "b"), vm.uiState.activityRows.map { it.turnId })
            assertFalse(vm.uiState.activityHasMore)
            vm.setModelFilter("new-model")
            page("c", "next2")
            assertEquals(listOf("c"), vm.uiState.activityRows.map { it.turnId })
        } finally { vm.disconnect() }
    }

    @Test fun `wire null and sentinel cursors end pagination without another request`() {
        for (cursor in listOf(JSONObject.NULL, "null", "", 42)) {
            val (vm, t) = fixture()
            try {
                val request = t.last("usage.turns")!!.payload
                assertFalse(request.has("cursor"))
                val id = t.sent.first { it.type == "usage.query" && it.payload.getString("groupBy") == "day" }.payload.getString("queryId")
                t.emit("usage.summary", summary("day", 1).put("queryId", id))
                // Parse serialized wire JSON; JSONObject.NULL must never become a cursor string.
                t.emit("usage.turns", JSONObject(JSONObject().put("queryId", request.getString("queryId"))
                    .put("rows", JSONArray()).put("nextCursor", cursor).put("error", JSONObject.NULL).toString()))
                assertNull(vm.uiState.activityCursor)
                assertFalse(vm.uiState.activityHasMore)
                assertNull(vm.uiState.error)
                val count = t.sent.size
                vm.loadMoreActivity()
                assertEquals(count, t.sent.size)
            } finally { vm.disconnect() }
        }
    }

    @Test fun `invalid paginated cursor reloads once and fresh failure remains retryable`() {
        val (vm, t) = fixture()
        try {
            val id = t.sent.first { it.type == "usage.query" && it.payload.getString("groupBy") == "day" }.payload.getString("queryId")
            t.emit("usage.summary", summary("day", 1).put("queryId", id))
            t.emit("usage.turns", JSONObject().put("queryId", t.last("usage.turns")!!.payload.getString("queryId"))
                .put("rows", JSONArray()).put("nextCursor", "123|turn-a"))
            vm.loadMoreActivity()
            assertEquals("123|turn-a", t.last("usage.turns")!!.payload.getString("cursor"))
            fun fail() = t.emit("usage.turns", JSONObject().put("queryId", t.last("usage.turns")!!.payload.getString("queryId"))
                .put("error", "USAGE_CURSOR_INVALID"))
            fail()
            assertFalse(t.last("usage.turns")!!.payload.has("cursor"))
            assertNull(vm.uiState.error)
            val count = t.sent.size
            fail()
            assertEquals(count, t.sent.size)
            assertEquals("USAGE_CURSOR_INVALID", vm.uiState.error)
            assertFalse(vm.uiState.isLoadingMore)
        } finally { vm.disconnect() }
    }

    @Test fun `run details decode database fields and ignore superseded turn`() {
        val (vm, t) = fixture()
        val a = ActivityRow("a", "agent-a", "Agent", "12:00", "model", "provider", 0, 0, 0.0, false, true, null)
        try {
            vm.showRunDetail(a)
            val first = t.last("usage.turn")!!.payload.getString("queryId")
            vm.showRunDetail(a.copy(turnId = "b"))
            val second = t.last("usage.turn")!!.payload.getString("queryId")
            fun detail(turn: String, id: String) = JSONObject().put("queryId", id).put("turnId", turn).put("rows", JSONArray().put(JSONObject()
                .put("tokens_in", 120).put("tokens_out", 30).put("tokens_cached", 10).put("cost_usd_micros", 25000)
                .put("latency_ms", 500).put("stop_reason", "budget").put("agent_id", "agent-a").put("session_id", "s")))
            t.emit("usage.turn", detail("a", first))
            assertNull(vm.uiState.runDetail)
            t.emit("usage.turn", detail("b", second))
            val run = vm.uiState.runDetail!!
            assertEquals(120L, run.inputTokens)
            assertEquals(30L, run.outputTokens)
            assertEquals(10L, run.cachedTokens)
            assertEquals(0.025, run.costUsd, 0.000001)
            assertEquals(500L, run.avgLatencyMs)
            assertEquals("budget", run.rounds.single().stopReason)
            assertEquals("agent-a", run.agentId)
            assertEquals("s", run.sessionId)
        } finally { vm.disconnect() }
    }

    @Test fun `positive token budget needs an explicitly selected agent`() {
        val (vm, t) = fixture()
        try {
            vm.setBudget("tokens_turn", 5000)
            assertNull(t.last("budgets.set"))
            vm.setAgentFilter("agent-a")
            vm.setBudget("tokens_turn", 5000)
            assertEquals("agent-a", t.last("budgets.set")!!.payload.getString("scopeId"))
            assertEquals(5000L, t.last("budgets.set")!!.payload.getLong("limit"))
        } finally { vm.disconnect() }
    }
}
