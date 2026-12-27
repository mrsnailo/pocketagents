package com.pocketagents.ui

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotesViewModelTest {

    private val transport = FakeTransport()

    private fun viewModel(): NotesViewModel {
        transport.connected = true
        return NotesViewModel.createForTest(transport)
    }

    private fun awaitSearch(condition: () -> Boolean, timeoutMs: Long = 3000): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(10L)
        }
        return condition()
    }

    private fun results(): JSONObject = JSONObject().apply {
        put("results", JSONArray().apply {
            put(JSONObject().apply {
                put("id", "n1")
                put("title", "Lead list")
                put("body", "ACME and Globex")
                put("tags", JSONArray().put("agent"))
                put("source", "agent")
                put("updatedAt", 10L)
            })
        })
    }

    @Test
    fun `connect performs an initial FTS search`() {
        val vm = viewModel()
        vm.connect()
        assertTrue(awaitSearch({ transport.last("notes.search") != null }))

        val frame = transport.last("notes.search")!!
        assertEquals("fts", frame.payload.getString("mode"))
        assertEquals(50, frame.payload.getInt("limit"))
    }

    @Test
    fun `query change re-runs the search`() {
        val vm = viewModel()
        vm.onQueryChange("acme")

        assertEquals("acme", transport.last("notes.search")!!.payload.getString("query"))
        assertEquals("acme", vm.uiState.query)
    }

    @Test
    fun `search results populate the note list`() {
        val vm = viewModel()
        vm.handleIncomingFrame("notes.results", results())

        assertEquals(1, vm.uiState.notes.size)
        assertEquals("Lead list", vm.uiState.notes.single().title)
    }

    @Test
    fun `save emits both body and content aliases`() {
        val vm = viewModel()
        vm.saveNote("Title", "Body", listOf("agent"), "agent", null)

        val frame = transport.last("notes.upsert")!!
        assertEquals("Body", frame.payload.getString("body"))
        assertEquals("Body", frame.payload.getString("content"))
        assertEquals("Title", frame.payload.getString("title"))
    }

    @Test
    fun `edit emits supersede with original id`() {
        val vm = viewModel()
        vm.onEditNote(NoteItem(id = "n1", title = "Old", body = "Old body"))
        vm.saveNote("New", "New body", emptyList(), "user", "n1")

        val frame = transport.last("notes.supersede")!!
        assertEquals("n1", frame.payload.getString("originalId"))
        assertEquals("New body", frame.payload.getString("content"))
    }

    @Test
    fun `delete emits notes delete and clears selection`() {
        val vm = viewModel()
        vm.handleIncomingFrame("notes.results", results())
        vm.onSelectNote(vm.uiState.notes.single())
        vm.deleteNote("n1")

        assertNull(vm.uiState.openNote)
        assertTrue(vm.uiState.notes.isEmpty())
        assertEquals("n1", transport.last("notes.delete")!!.payload.getString("id"))
    }

    @Test
    fun `upserted note replaces the local copy`() {
        val vm = viewModel()
        vm.handleIncomingFrame("notes.results", results())
        vm.handleIncomingFrame("notes.upserted", JSONObject().apply {
            put("id", "n1")
            put("title", "Lead list v2")
            put("content", "New body")
            put("updatedAt", 20L)
        })

        assertEquals(1, vm.uiState.notes.size)
        assertEquals("Lead list v2", vm.uiState.notes.single().title)
        assertEquals("New body", vm.uiState.notes.single().body)
    }

    @Test
    fun `mutations wait for ready and flush in order across reconnects`() {
        transport.autoReady = false
        val vm = NotesViewModel.createForTest(transport)
        vm.saveNote("New", "Body", emptyList(), "user", null)
        vm.connect()
        vm.saveNote("Edited", "Body", emptyList(), "user", "n1")
        vm.deleteNote("n2")
        assertTrue(transport.sent.isEmpty())
        transport.ready()
        assertEquals(listOf("notes.upsert", "notes.supersede", "notes.delete"), transport.sent.filter { it.type != "notes.search" }.map { it.type })
        val count = transport.sent.size
        transport.ready()
        assertEquals(count + 1, transport.sent.size)
        transport.disconnect()
        vm.deleteNote("n3")
        assertEquals(count + 1, transport.sent.size)
        transport.ready()
        assertEquals("n3", transport.last("notes.delete")!!.payload.getString("id"))
        vm.disconnect()
    }

    @Test
    fun `superseded response removes original and updates selection`() {
        val vm = viewModel()
        vm.handleIncomingFrame("notes.results", results())
        vm.onSelectNote(vm.uiState.notes.single())
        vm.handleIncomingFrame("notes.superseded", JSONObject().apply {
            put("id", "n-new")
            put("originalId", "n1")
            put("title", "Replacement")
        })
        assertEquals(listOf("n-new"), vm.uiState.notes.map { it.id })
        assertEquals("n-new", vm.uiState.openNote?.id)
    }
    @Test
    fun `queued mutations retain the project at creation`() {
        val vm = viewModel()
        transport.connected = false
        vm.setProject("project-a")
        vm.saveNote("A", "body", emptyList(), "user", null)
        vm.setProject("project-b")
        vm.connect()
        assertEquals("project-a", transport.last("notes.upsert")!!.payload.getString("projectId"))
        assertEquals("project-b", transport.last("notes.search")!!.payload.getString("projectId"))
    }

    @Test
    fun `search rejects stale sequence and wrong project without fabricating paths`() {
        val vm = viewModel()
        vm.setProject("project-a")
        vm.onQueryChange("latest")
        val seq = transport.last("notes.search")!!.payload.getInt("clientSeq")
        val old = results().put("clientSeq", seq - 1).put("projectId", "project-a")
        vm.handleIncomingFrame("notes.results", old)
        assertTrue(vm.uiState.notes.isEmpty())
        vm.handleIncomingFrame("notes.results", results().put("clientSeq", seq).put("projectId", "project-b"))
        assertTrue(vm.uiState.notes.isEmpty())
        val valid = results().put("clientSeq", seq).put("projectId", "project-a")
        valid.getJSONArray("results").getJSONObject(0).put("projectId", "project-a")
        vm.handleIncomingFrame("notes.results", valid)
        assertEquals("project-a", vm.uiState.notes.single().projectId)
        assertEquals("", vm.uiState.notes.single().path)
    }

}
