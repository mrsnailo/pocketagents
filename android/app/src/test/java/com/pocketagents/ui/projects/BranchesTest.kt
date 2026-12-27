package com.pocketagents.ui.projects

import com.pocketagents.ui.FakeTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BranchesTest {
    private val transport = FakeTransport()

    private fun vm(): ProjectsViewModel = ProjectsViewModel.createForTest(transport).also { it.connect() }

    private fun work(
        id: String = "s1", branch: String = "pa/fix-login", live: Boolean = true, ahead: Int = 0, dirty: Int = 0,
        files: Int = 0, size: Long = 0, lastUsedAt: Long = 0,
    ) = SessionWork(id, "agent-a", branch, if (live) "active" else "parked", live, ahead, dirty, "main", lastUsedAt, files, size)

    private fun session(id: String, live: Boolean, extra: JSONObject.() -> Unit = {}) = JSONObject().apply {
        put("sessionId", id); put("agentId", "agent-a"); put("branch", "pa/$id"); put("baseBranch", "main")
        put("status", if (live) "active" else "parked"); put("live", live); put("ahead", 1); put("dirty", 2)
        extra()
    }

    @Test
    fun `git state carries worktree stats and the live limit`() {
        val state = ProjectsParsing.gitState(JSONObject().apply {
            put("projectId", "p1"); put("isRepo", true)
            put("liveWorktrees", 1); put("maxLiveWorktrees", 5)
            put("sessions", JSONArray()
                .put(session("s1", true) { put("lastUsedAt", 5000L); put("filesChanged", 3); put("sizeBytes", 2_500_000L) })
                .put(session("s2", false) { put("lastUsedAt", 9000L); put("filesChanged", 1); put("sizeBytes", 0) }))
        })
        assertEquals(1, state.liveWorktrees)
        assertEquals(5, state.maxLiveWorktrees)
        val s1 = state.sessions.first()
        assertEquals(listOf("main", 5000L, 3, 2_500_000L), listOf(s1.baseBranch, s1.lastUsedAt, s1.filesChanged, s1.sizeBytes))
        // Live first, then the most recently used.
        assertEquals(listOf("s1", "s2"), BranchesFormat.sorted(state.sessions.reversed()).map { it.sessionId })
    }

    @Test
    fun `a runtime without the new fields still yields usable numbers`() {
        val state = ProjectsParsing.gitState(JSONObject().apply {
            put("projectId", "p1"); put("isRepo", true)
            put("sessions", JSONArray().put(session("s1", true)).put(session("s2", false)))
        })
        assertEquals(1, state.liveWorktrees)
        assertEquals(5, state.maxLiveWorktrees)
        assertEquals(2, state.sessions.first().filesChanged)
    }

    @Test
    fun `branch card lines say what the branch holds`() {
        assertEquals("Nothing to keep", BranchesFormat.stats(work()))
        assertEquals("1 file changed · 1 commit", BranchesFormat.stats(work(ahead = 1, files = 1)))
        assertEquals("3 files changed · 2 commits · 1 uncommitted", BranchesFormat.stats(work(ahead = 2, dirty = 1, files = 3)))
        val now = 10L * 24 * 60 * 60 * 1000
        assertEquals("Active 3 h ago · 2.4 MB · Live", BranchesFormat.activity(work(size = 2_500_000, lastUsedAt = now - 3 * 60 * 60 * 1000), now))
        assertEquals("Active 2 days ago · Parked", BranchesFormat.activity(work(live = false, lastUsedAt = now - 2L * 24 * 60 * 60 * 1000), now))
        assertEquals("Active just now · Live", BranchesFormat.activity(work(lastUsedAt = now), now))
        assertEquals("Fix login · Code Reviewer", BranchesFormat.owner("Fix login", "Code Reviewer"))
        assertEquals("Untitled chat", BranchesFormat.owner("", null))
        assertEquals("2 of 5 live worktrees", BranchesFormat.limitLine(2, 5))
        assertTrue(BranchesFormat.limitHelp(5).contains("At 5, merge or discard one"))
    }

    @Test
    fun `discard names what is lost in plain words`() {
        assertEquals(
            "Throws away what “Fix login” changed: 3 files changed, 1 with unsaved edits. Main stays as it is and the chat stays. This cannot be undone.",
            BranchesFormat.discardBody(work(ahead = 2, dirty = 1, files = 3), "Fix login"),
        )
        assertEquals(
            "Throws away what this chat changed: 1 file changed. Main stays as it is and the chat stays. This cannot be undone.",
            BranchesFormat.discardBody(work(live = false, ahead = 1, files = 1), null),
        )
        assertEquals(
            "Throws away what “A” changed: nothing yet. Main stays as it is and the chat stays. This cannot be undone.",
            BranchesFormat.discardBody(work(), "A"),
        )
    }

    @Test
    fun `chat menu line and changes summary`() {
        assertEquals("Nothing changed yet", BranchesFormat.chatMenuLine(null))
        assertEquals("2 files changed. Review, keep or discard.", BranchesFormat.chatMenuLine(work(files = 2)))
        assertEquals("Nothing changed yet", BranchesFormat.chatMenuLine(work()))
        assertEquals("1 file with unsaved edits", BranchesFormat.chatMenuLine(work(dirty = 1)))
        assertEquals("Fix login, Code Reviewer · 1 file with unsaved edits", BranchesFormat.changesSecondary(work(ahead = 2, dirty = 1), "Fix login", "Code Reviewer"))
        assertEquals("", BranchesFormat.changesSecondary(work(ahead = 1), null, null))
        assertEquals("1 file with unsaved edits. Ask the agent to finish, or discard.", BranchesFormat.uncommittedNote(1))
        assertEquals("Modified · src/app", BranchesFormat.fileLine(ChangedFile("src/app/Main.kt", null, "M", 1, 1, false)))
        assertEquals("Added, unsaved edits · /", BranchesFormat.fileLine(ChangedFile("notes.txt", null, "?", null, null, false)))
        assertEquals("A", BranchesFormat.statusLetter(ChangedFile("notes.txt", null, "?", null, null, false)))
    }

    @Test
    fun `clear previews first, then clears only on confirm`() {
        val vm = vm()
        vm.openClear("p1")
        val preview = transport.last("projects.worktrees.clear")!!.payload
        assertEquals("p1", preview.getString("projectId"))
        assertFalse(preview.has("confirm"))
        assertTrue(vm.uiState.clear!!.loading)
        // Nothing is sent while the preview is still loading.
        vm.confirmClear()
        assertEquals(1, transport.sent.count { it.type == "projects.worktrees.clear" })

        vm.handleFrame("projects.worktrees.clear", JSONObject().put("ok", true).put("projectId", "p1").put("applied", false)
            .put("removed", JSONArray().put(JSONObject().put("sessionId", "s1").put("branch", "pa/empty")))
            .put("parked", JSONArray().put(JSONObject().put("sessionId", "s2").put("branch", "pa/idle"))))
        val plan = vm.uiState.clear!!
        assertFalse(plan.loading)
        assertEquals(
            "Removes 1 branch with nothing to keep and frees 1 idle worktree (its commits stay on the branch). Nothing unmerged is lost.",
            BranchesFormat.clearBody(plan),
        )

        vm.confirmClear()
        assertTrue(transport.last("projects.worktrees.clear")!!.payload.getBoolean("confirm"))
        assertTrue(vm.uiState.clear!!.working)
        vm.handleFrame("projects.worktrees.clear", JSONObject().put("ok", true).put("projectId", "p1").put("applied", true)
            .put("removed", JSONArray().put(JSONObject().put("sessionId", "s1").put("branch", "pa/empty")))
            .put("parked", JSONArray().put(JSONObject().put("sessionId", "s2").put("branch", "pa/idle"))))
        assertNull(vm.uiState.clear)
        assertEquals("Removed 1 branch. Freed 1 worktree", vm.uiState.notice)
        assertEquals("p1", transport.last("projects.gitState")!!.payload.getString("projectId"))
    }

    @Test
    fun `an empty clear plan cannot be confirmed and a failed one says why`() {
        val vm = vm()
        vm.openClear("p1")
        vm.handleFrame("projects.worktrees.clear", JSONObject().put("ok", true).put("projectId", "p1").put("applied", false)
            .put("removed", JSONArray()).put("parked", JSONArray()))
        assertNull(BranchesFormat.clearBody(vm.uiState.clear!!))
        vm.confirmClear()
        assertEquals(1, transport.sent.count { it.type == "projects.worktrees.clear" })
        vm.closeClear()
        assertNull(vm.uiState.clear)

        vm.openClear("p1")
        vm.handleFrame("projects.worktrees.clear", JSONObject().put("ok", false).put("projectId", "p1").put("reason", "LOCAL_COPY_MISSING: gone"))
        assertEquals("The local copy was deleted.", vm.uiState.clear!!.error)
        assertEquals("Removed 2 branches", BranchesFormat.clearedNotice(2, 0))
        assertEquals("Freed 3 worktrees", BranchesFormat.clearedNotice(0, 3))
    }

    @Test
    fun `merge and discard report what happened`() {
        val vm = vm()
        vm.handleFrame("projects.gitState", JSONObject().put("ok", true).put("projectId", "p1")
            .put("state", JSONObject().put("projectId", "p1").put("isRepo", true).put("defaultBranch", "main")))
        vm.finishSession("p1", "s1", "merge")
        vm.handleFrame("git.session.finish", JSONObject().put("ok", true).put("projectId", "p1").put("sessionId", "s1").put("action", "merge")
            .put("branch", "pa/x").put("mergeKind", "fast_forward").put("commits", 2))
        assertEquals("Kept. The changes are in main.", vm.uiState.notice)
        assertFalse("s1" in vm.uiState.finishing)
        vm.handleFrame("git.session.finish", JSONObject().put("ok", true).put("projectId", "p1").put("sessionId", "s2").put("action", "discard").put("branch", "pa/y"))
        assertEquals("Discarded this chat's changes", vm.uiState.notice)
        vm.handleFrame("git.session.finish", JSONObject().put("ok", false).put("projectId", "p1").put("sessionId", "s3").put("action", "merge")
            .put("error", "SESSION_UNCOMMITTED_CHANGES: 1 file"))
        assertEquals("Some files still have unsaved edits. Ask the agent to finish, or discard.", vm.uiState.notice)
    }
}
