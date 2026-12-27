package com.pocketagents.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotesUiStateTest {

    private fun note(
        id: String = "n-1",
        title: String = "Deploy",
        body: String = "deploy to prod",
        tags: List<String> = listOf("deploy"),
        source: String = "agent",
        supersededBy: String? = null,
        updatedAt: Long = 1000,
    ): NoteItem =
        NoteItem(id, title, body, tags, source, supersededBy, updatedAt)

    private fun state(vararg notes: NoteItem) = NotesUiState(notes = notes.toList())

    // ---- filteredNotes: search filtering ----

    @Test
    fun `filteredNotes excludes superseded notes by default`() {
        val uiState = state(
            note(id = "a", title = "Active", supersededBy = null),
            note(id = "b", title = "Superseded", supersededBy = "n-2"),
        )
        val result = NotesScreenState.filteredNotes(uiState)
        assertEquals(1, result.size)
        assertEquals("Active", result.single().title)
    }

    @Test
    fun `filteredNotes matches query against title and body`() {
    val uiState = state(
        note(title = "Deploy checklist", body = "prod", tags = emptyList()),
        note(title = "Weekly review", body = "sprint notes", tags = emptyList()),
    )
    val result = NotesScreenState.filteredNotes(uiState.copy(query = "deploy"))
    assertEquals(1, result.size)
    assertEquals("Deploy checklist", result.single().title)

    val bodyMatch = NotesScreenState.filteredNotes(uiState.copy(query = "sprint"))
    assertEquals(1, bodyMatch.size)
    assertEquals("Weekly review", bodyMatch.single().title)
    }

    @Test
    fun `filteredNotes empty query returns all active notes`() {
        val uiState = state(note(title = "A"), note(title = "B"))
        assertEquals(2, NotesScreenState.filteredNotes(uiState.copy(query = "")).size)
    }

    @Test
    fun `filteredNotes is case insensitive`() {
        val uiState = state(note(title = "Deploy Prod"))
        assertEquals(1, NotesScreenState.filteredNotes(uiState.copy(query = "DEPLOY")).size)
        assertEquals(1, NotesScreenState.filteredNotes(uiState.copy(query = "prod")).size)
    }

    // ---- filteredNotes: tag filtering ----

    @Test
    fun `filteredNotes filters by source tag`() {
        val uiState = state(
            note(source = "agent"),
            note(source = "user"),
            note(source = "summary"),
        )
        assertEquals(1, NotesScreenState.filteredNotes(uiState.copy(tagFilter = "agent")).size)
        assertEquals(1, NotesScreenState.filteredNotes(uiState.copy(tagFilter = "user")).size)
        assertEquals(1, NotesScreenState.filteredNotes(uiState.copy(tagFilter = "summary")).size)
        assertEquals(3, NotesScreenState.filteredNotes(uiState.copy(tagFilter = "All")).size)
    }

    @Test
    fun `filteredNotes filters by note tags`() {
        val uiState = state(
            note(tags = listOf("deploy", "urgent")),
            note(tags = listOf("review")),
        )
        val result = NotesScreenState.filteredNotes(uiState.copy(tagFilter = "urgent"))
        assertEquals(1, result.size)
        assertTrue(result.all { it.tags.contains("urgent") })
    }

    @Test
    fun `filteredNotes orders by updatedAt descending`() {
        val uiState = state(
            note(id = "old", title = "Old", updatedAt = 1000),
            note(id = "new", title = "New", updatedAt = 2000),
        )
        val result = NotesScreenState.filteredNotes(uiState)
        assertEquals(2, result.size)
        assertEquals("new", result[0].id)
        assertEquals("old", result[1].id)
    }

    // ---- state transitions ----

    @Test
    fun `withQuery sets query and clears selection`() {
        val uiState = state(note(title = "A")).copy(openNote = note(title = "A"))
        val next = NotesScreenState.withQuery(uiState, "deploy")
        assertEquals("deploy", next.query)
        assertNull(next.openNote)
    }

    @Test
    fun `withTagFilter sets tag and clears selection`() {
        val uiState = state(note(title = "A")).copy(openNote = note(title = "A"))
        val next = NotesScreenState.withTagFilter(uiState, "user")
        assertEquals("user", next.tagFilter)
        assertNull(next.openNote)
    }

    @Test
    fun `selectNote opens the note`() {
        val uiState = state(note(title = "A"))
        val next = NotesScreenState.selectNote(uiState, note(title = "A"))
        assertEquals("A", next.openNote?.title)
    }

    @Test
    fun `clearSelection removes the open note`() {
        val uiState = state(note(title = "A")).copy(openNote = note(title = "A"))
        val next = NotesScreenState.clearSelection(uiState)
        assertNull(next.openNote)
    }

    @Test
    fun `openEditor populates editor fields and sets editingId`() {
        val uiState = state(note(id = "n-1", title = "Edit me", body = "body", tags = listOf("a", "b"), source = "user"))
        val next = NotesScreenState.openEditor(uiState, note(id = "n-1", title = "Edit me", body = "body", tags = listOf("a", "b"), source = "user"))
        assertTrue(next.isEditorOpen)
        assertEquals("n-1", next.editingId)
        assertEquals("Edit me", next.editorTitle)
        assertEquals("body", next.editorBody)
        assertEquals("a,b", next.editorTags)
        assertEquals("user", next.editorSource)
        assertNull(next.openNote)
    }

    @Test
    fun `openEditor for new note uses empty fields`() {
        val uiState = state(note(title = "A"))
        val next = NotesScreenState.openEditor(uiState, null)
        assertTrue(next.isEditorOpen)
        assertNull(next.editingId)
        assertEquals("", next.editorTitle)
        assertEquals("", next.editorBody)
        assertEquals("agent", next.editorSource)
    }

    @Test
    fun `closeEditor resets editor state`() {
        val uiState = state(note(title = "A")).copy(
            isEditorOpen = true,
            editingId = "n-1",
            editorTitle = "t",
            editorBody = "b",
            editorTags = "a",
            editorSource = "user",
        )
        val next = NotesScreenState.closeEditor(uiState)
        assertFalse(next.isEditorOpen)
        assertNull(next.editingId)
        assertEquals("", next.editorTitle)
        assertEquals("", next.editorBody)
        assertEquals("", next.editorTags)
        assertEquals("agent", next.editorSource)
    }

    @Test
    fun `relativeTime formats recent and older timestamps`() {
        val now = System.currentTimeMillis()
        assertEquals("0 sec ago", NotesScreenState.relativeTime(now, now))
        assertEquals("30 sec ago", NotesScreenState.relativeTime(now - 30_000, now))
        assertEquals("5 min ago", NotesScreenState.relativeTime(now - 5 * 60 * 1000, now))
        assertEquals("2 hr ago", NotesScreenState.relativeTime(now - 2 * 60 * 60 * 1000, now))
        assertEquals("1 day ago", NotesScreenState.relativeTime(now - 25 * 60 * 60 * 1000, now))
    }

    @Test
    fun `newNoteId generates unique ids`() {
        assertNotEquals(NotesScreenState.newNoteId(), NotesScreenState.newNoteId())
    }

    @Test
    fun `project scope uses ownership rather than a path prefix`() {
        val owned = NoteItem("a", "A", "body", path = "other-name/a.md", projectId = "project-a")
        val other = NoteItem("b", "B", "body", path = "lead-gen/b.md", projectId = "project-b")
        val unknown = NoteItem("c", "C", "body", path = "lead-gen/c.md")
        val state = NotesUiState(notes = listOf(owned, other, unknown), activeProjectId = "project-a")
        assertEquals(listOf("a"), NotesScreenState.filteredNotes(state).map { it.id })
        assertEquals(3, NotesScreenState.filteredNotes(state.copy(memoryScope = "global")).size)
    }

    private fun assertNotEquals(a: String, b: String) {
        org.junit.Assert.assertNotEquals(a, b)
    }
}
