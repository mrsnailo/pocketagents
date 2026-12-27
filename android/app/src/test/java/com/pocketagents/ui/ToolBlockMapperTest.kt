package com.pocketagents.ui

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ToolBlockMapperTest {

    @Test
    fun `pretty tool names use uppercase dotted form`() {
        assertEquals("WEB.SEARCH", ToolBlockMapper.prettyToolName("web_search"))
        assertEquals("SEND.EMAIL", ToolBlockMapper.prettyToolName("send_email"))
        assertEquals("READ", ToolBlockMapper.prettyToolName("filesystem.read"))
        assertEquals("HTTP.GET", ToolBlockMapper.prettyToolName("http_get"))
    }

    @Test
    fun `durations round to seconds with one decimal`() {
        assertNull(ToolBlockMapper.formatDuration(null))
        assertEquals("480ms", ToolBlockMapper.formatDuration(480))
        assertEquals("2.4s", ToolBlockMapper.formatDuration(2_400))
        assertEquals("10.0s", ToolBlockMapper.formatDuration(10_000))
    }

    @Test
    fun `running delta parses into a running chip`() {
        val delta = JSONObject()
            .put("callId", "call-1")
            .put("name", "web_search")
            .put("status", "running")
            .put("arguments", JSONObject().put("query", "acme"))
            .toString()

        val chip = ToolBlockMapper.parseToolDelta(delta)!!

        assertEquals("web_search", chip.name)
        assertEquals(ToolStatus.RUNNING, chip.status)
        assertEquals("call-1", chip.callId)
        assertNull(chip.duration)
        assertTrue(chip.argumentsText!!.contains("acme"))
    }

    @Test
    fun `completed delta carries duration result and bounded detail`() {
        val delta = JSONObject()
            .put("callId", "call-2")
            .put("name", "web_search")
            .put("status", "done")
            .put("durationMs", 2_400)
            .put("result", "18 RESULTS")
            .put("detail", "x".repeat(2_000))
            .toString()

        val chip = ToolBlockMapper.parseToolDelta(delta)!!

        assertEquals(ToolStatus.DONE, chip.status)
        assertEquals("2.4s", chip.duration)
        assertEquals("18 RESULTS", chip.result)
        assertEquals(2_000, chip.detail!!.length)
    }

    @Test
    fun `malformed deltas are ignored instead of leaking raw json`() {
        assertNull(ToolBlockMapper.parseToolDelta("not json"))
        assertNull(ToolBlockMapper.parseToolDelta(JSONObject().put("name", "").toString()))
    }

    @Test
    fun `merge updates a chip in place by call id`() {
        val running = ToolCall(name = "web_search", status = ToolStatus.RUNNING, callId = "c1")
        val done = running.copy(status = ToolStatus.DONE, duration = "1.2s", result = "12 RESULTS")

        val merged = ToolBlockMapper.mergeToolCall(listOf(running), done)

        assertEquals(1, merged.size)
        assertEquals(ToolStatus.DONE, merged[0].status)
        assertEquals("1.2s", merged[0].duration)
    }

    @Test
    fun `tool result rows build a chip from their block record`() {
        val blocks = """[{"type":"tool_result","callId":"c9","toolName":"send_email","ok":true,"durationMs":1700,"preview":"18 SENT"}]"""

        val chip = ToolBlockMapper.chipFromToolRow(blocks, "delivery report")!!

        assertEquals("send_email", chip.name)
        assertEquals(ToolStatus.DONE, chip.status)
        assertEquals("1.7s", chip.duration)
        assertEquals("18 SENT", chip.result)
        assertEquals("delivery report", chip.detail)
        assertEquals("c9", chip.callId)
    }

    @Test
    fun `failed tool result is marked as an error chip`() {
        val blocks = """[{"type":"tool_result","callId":"c10","toolName":"web_search","ok":false,"durationMs":300,"preview":"TIMEOUT"}]"""

        assertEquals(ToolStatus.ERROR, ToolBlockMapper.chipFromToolRow(blocks, null)!!.status)
    }

    @Test
    fun `assistant tool call blocks are detectable but yield no chip`() {
        val blocks = """[{"type":"tool_call","callId":"c1","name":"web_search","arguments":"{}"}]"""

        assertTrue(ToolBlockMapper.hasToolCallBlocks(blocks))
        assertNull(ToolBlockMapper.chipFromToolRow(blocks, null))
        assertFalse(ToolBlockMapper.hasToolCallBlocks("[]"))
        assertFalse(ToolBlockMapper.hasToolCallBlocks(null))
    }
}
