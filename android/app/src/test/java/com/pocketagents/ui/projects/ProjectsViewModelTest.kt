package com.pocketagents.ui.projects

import com.pocketagents.ui.FakeTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectsViewModelTest {
    private val transport = FakeTransport()

    private fun vm(): ProjectsViewModel = ProjectsViewModel.createForTest(transport).also { it.connect() }

    private fun gitState(projectId: String) = JSONObject().apply {
        put("projectId", projectId)
        put("type", "git_repo")
        put("isRepo", true)
        put("localMissing", false)
        put("cloning", false)
        put("remoteUrl", "https://github.com/octocat/Hello-World")
        put("host", "github.com")
        put("defaultBranch", "master")
        put("status", JSONObject().apply {
            put("branch", "master"); put("detached", false); put("unborn", false)
            put("upstream", "origin/master"); put("ahead", 1); put("behind", 2)
            put("dirty", JSONObject().put("staged", 0).put("modified", 2).put("untracked", 1).put("conflicted", 0).put("total", 3))
            put("truncated", false)
        })
        put("lastFetchAt", 1000L)
        put("sessions", JSONArray().put(JSONObject().apply {
            put("sessionId", "s1"); put("agentId", "agent-a"); put("branch", "pa/a/s1-work")
            put("status", "parked"); put("live", false); put("ahead", 2); put("dirty", 0)
        }))
        put("unmergedSessions", 1)
        put("storageBytes", 2_500_000L)
    }

    @Test
    fun `ready loads projects and clone jobs, then git state per git project`() {
        val vm = vm()
        assertNotNull(transport.last("projects.list"))
        assertNotNull(transport.last("projects.clone.list"))
        vm.handleFrame("projects.list", JSONObject().put("projects", JSONArray()
            .put(JSONObject().put("id", "p1").put("name", "Hello").put("type", "git_repo"))
            .put(JSONObject().put("id", "p2").put("name", "Notes").put("type", "notes_only"))))
        assertEquals(2, vm.uiState.projects.size)
        val requests = transport.sent.filter { it.type == "projects.gitState" }
        assertEquals(listOf("p1"), requests.map { it.payload.getString("projectId") })

        vm.handleFrame("projects.gitState", JSONObject().put("ok", true).put("projectId", "p1").put("state", gitState("p1")))
        val state = vm.uiState.gitStates.getValue("p1")
        assertEquals("master · ↑1 ↓2 · 3 changed", ProjectsFormat.summary(state))
        assertEquals(1, state.unmergedSessions)
        assertEquals("pa/a/s1-work", state.sessions.single().branch)
        assertEquals("1 commits ahead, 2 behind origin/master", ProjectsFormat.aheadBehindDescription(state))
    }

    @Test
    fun `clone from url validates locally and tracks progress until done`() {
        val vm = vm()
        vm.openAddSheet()
        vm.chooseMode(AddProjectMode.URL)
        vm.cloneUrl("git@github.com:a/b.git", null, null)
        assertNotNull(vm.uiState.formError)
        assertNull(transport.last("projects.clone"))
        vm.cloneUrl("https://me:tok@github.com/a/b", null, null)
        assertNull(transport.last("projects.clone"))

        vm.cloneUrl(" https://github.com/octocat/Hello-World ", "", "Hello")
        val sent = transport.last("projects.clone")!!.payload
        assertEquals("https://github.com/octocat/Hello-World", sent.getString("url"))
        assertFalse(sent.has("branch"))
        assertEquals("Hello", sent.getString("name"))
        assertTrue(vm.uiState.submitting)

        val job = JSONObject().put("jobId", "j1").put("projectId", "p9").put("name", "Hello").put("state", "running").put("phase", "receiving").put("percent", 40).put("overallPercent", 35).put("receivedBytes", 2048)
        vm.handleFrame("projects.clone", JSONObject().put("ok", true).put("jobId", "j1").put("projectId", "p9").put("job", job))
        assertFalse(vm.uiState.isAddSheetOpen)
        assertEquals(35, vm.uiState.cloneJobs.getValue("j1").overallPercent)
        vm.handleFrame("git.progress", JSONObject(job.toString()).put("overallPercent", 80))
        assertEquals(80, vm.uiState.cloneJobs.getValue("j1").overallPercent)
        vm.handleFrame("git.progress", JSONObject(job.toString()).put("state", "done").put("phase", "done").put("overallPercent", 100))
        assertTrue(vm.uiState.cloneJobs.isEmpty())
        val before = transport.sent.count { it.type == "projects.list" }
        vm.handleFrame("projects.cloned", JSONObject().put("ok", true).put("project", JSONObject().put("name", "Hello")))
        assertEquals("Cloned Hello", vm.uiState.notice)
        assertEquals(before + 1, transport.sent.count { it.type == "projects.list" })
    }

    @Test
    fun `failed clone explains the code`() {
        val vm = vm()
        vm.handleFrame("git.progress", JSONObject().put("jobId", "j2").put("projectId", "p").put("name", "Big").put("state", "failed").put("phase", "receiving").put("errorCode", "CLONE_TOO_LARGE").put("error", "x"))
        assertEquals("Repository is larger than the clone limit. Nothing was kept.", vm.uiState.notice)
    }

    @Test
    fun `github picker falls back to name entry without an account and passes the account when present`() {
        val vm = vm()
        vm.openAddSheet()
        vm.chooseMode(AddProjectMode.GITHUB)
        assertNotNull(transport.last("github.repos.list"))
        vm.handleFrame("github.repos.list", JSONObject().put("ok", false).put("reason", "NO_GITHUB_ACCOUNT"))
        assertTrue(vm.uiState.githubUnavailable)
        vm.cloneGithub("octocat", "Hello-World", null)
        val anon = transport.last("projects.clone")!!.payload
        assertEquals("octocat", anon.getJSONObject("github").getString("owner"))
        assertFalse(anon.has("accountRef"))

        vm.handleFrame("github.repos.list", JSONObject().put("ok", true).put("accountRef", "git:github.com").put("repos", JSONArray()
            .put(JSONObject().put("owner", "me").put("name", "private-repo").put("fullName", "me/private-repo").put("private", true))))
        assertFalse(vm.uiState.githubUnavailable)
        assertTrue(vm.uiState.githubRepos!!.single().isPrivate)
        vm.cloneGithub("me", "private-repo", "dev")
        val authed = transport.last("projects.clone")!!.payload
        assertEquals("git:github.com", authed.getString("accountRef"))
        assertEquals("dev", authed.getString("branch"))
    }

    @Test
    fun `new empty repo asks for an initial commit and session finish reports conflicts`() {
        val vm = vm()
        vm.createProject("  ", "git_repo", true)
        assertNull(transport.last("projects.create"))
        vm.createProject("Fresh", "git_repo", true)
        assertTrue(transport.last("projects.create")!!.payload.getBoolean("initialCommit"))
        vm.createProject("Notes", "notes_only", true)
        assertFalse(transport.last("projects.create")!!.payload.has("initialCommit"))

        vm.finishSession("p1", "s1", "merge")
        assertEquals("merge", transport.last("git.session.finish")!!.payload.getString("action"))
        vm.handleFrame("git.session.finish", JSONObject().put("ok", false).put("projectId", "p1").put("error", "MERGE_CONFLICT: aborted").put("conflicts", JSONArray().put("a.txt")))
        assertEquals("Merge conflict in a.txt. Nothing changed.", vm.uiState.notice)
        assertEquals("p1", transport.last("projects.gitState")!!.payload.getString("projectId"))
    }

    @Test
    fun `github repo parsing accepts names and urls`() {
        assertEquals("octocat" to "Hello-World", ProjectsFormat.parseGithubRepo("octocat/Hello-World"))
        assertEquals("octocat" to "Hello-World", ProjectsFormat.parseGithubRepo("https://github.com/octocat/Hello-World.git"))
        assertNull(ProjectsFormat.parseGithubRepo("octocat"))
        assertNull(ProjectsFormat.parseGithubRepo("-bad/repo"))
        assertEquals("2.4 MB", ProjectsFormat.bytes(2_500_000))
    }
}

class ProjectsGitActionsTest {
    private val transport = com.pocketagents.ui.FakeTransport()

    private fun vm(): ProjectsViewModel = ProjectsViewModel.createForTest(transport).also { it.connect() }

    @Test
    fun `pull sends the frame once and reports the outcome`() {
        val vm = vm()
        vm.pull("p1")
        vm.pull("p1")
        assertEquals(1, transport.sent.count { it.type == "projects.pull" })
        assertTrue("p1" in vm.uiState.pulling)
        vm.handleFrame("projects.pull", JSONObject().put("ok", true).put("projectId", "p1")
            .put("result", JSONObject().put("outcome", "fast_forward").put("commits", 2).put("branch", "master")))
        assertFalse("p1" in vm.uiState.pulling)
        assertEquals("Pulled 2 commits into master", vm.uiState.notice)
        vm.handleFrame("projects.pull", JSONObject().put("ok", false).put("projectId", "p1").put("code", "PULL_DIVERGED").put("reason", "PULL_DIVERGED: x"))
        assertTrue(vm.uiState.notice!!.startsWith("Local and remote history have diverged"))
    }

    @Test
    fun `push previews the commits, then pushes exactly the previewed tip`() {
        val vm = vm()
        vm.previewPush("p1")
        assertNotNull(transport.last("projects.push.preview"))
        val plan = JSONObject().put("remote", "origin").put("remoteUrl", "https://github.com/o/r.git").put("branch", "main")
            .put("headOid", "a".repeat(40)).put("remoteOid", "b".repeat(40)).put("commitCount", 2).put("isDefaultBranch", true)
            .put("commits", JSONArray().put(JSONObject().put("oid", "a".repeat(40)).put("subject", "Second")).put(JSONObject().put("oid", "c".repeat(40)).put("subject", "First")))
        vm.handleFrame("projects.push.preview", JSONObject().put("ok", true).put("projectId", "p1").put("plan", plan))
        val preview = vm.uiState.pushPreview!!
        assertEquals(listOf("Second", "First"), preview.commits.map { it.subject })
        assertTrue(preview.isDefaultBranch)
        vm.confirmPush()
        val sent = transport.last("projects.push")!!.payload
        assertEquals("a".repeat(40), sent.getString("headOid"))
        assertTrue(vm.uiState.pushing)
        vm.handleFrame("projects.push", JSONObject().put("ok", true).put("projectId", "p1").put("pushed", 2).put("remote", "origin").put("branch", "main"))
        assertNull(vm.uiState.pushPreview)
        assertEquals("Pushed 2 commits to origin/main", vm.uiState.notice)
        // Up to date: no confirmation sheet.
        vm.previewPush("p1")
        vm.handleFrame("projects.push.preview", JSONObject().put("ok", true).put("projectId", "p1").put("plan", JSONObject(plan.toString()).put("remoteOid", "a".repeat(40))))
        assertNull(vm.uiState.pushPreview)
        assertEquals("Nothing to push: origin/main is up to date", vm.uiState.notice)
    }

    @Test
    fun `changes lists files then one file's typed diff lines`() {
        val vm = vm()
        vm.openChanges("p1", "s1")
        val req = transport.last("projects.diff")!!.payload
        assertEquals("s1", req.getString("sessionId"))
        vm.handleFrame("projects.diff", JSONObject().put("ok", true).put("projectId", "p1").put("sessionId", "s1").put("label", "pa/x vs main")
            .put("files", JSONArray().put(JSONObject().put("path", "src/a.kt").put("status", "M").put("additions", 3).put("deletions", 1).put("binary", false)))
            .put("untracked", JSONArray().put("new.txt")).put("additions", 3).put("deletions", 1))
        val changes = vm.uiState.changes!!
        assertFalse(changes.loading)
        assertEquals(listOf("M src/a.kt", "? new.txt"), changes.files.map { "${it.status} ${it.path}" })
        // A reply for another session is ignored.
        vm.handleFrame("projects.diff", JSONObject().put("ok", true).put("projectId", "p1").put("sessionId", "s2").put("files", JSONArray()))
        assertEquals(2, vm.uiState.changes!!.files.size)

        vm.openChangedFile(changes.files[1])
        assertTrue(transport.last("projects.diff.file")!!.payload.getBoolean("untracked"))
        vm.handleFrame("projects.diff.file", JSONObject().put("ok", true).put("projectId", "p1").put("path", "new.txt")
            .put("patch", "diff --git a/new.txt b/new.txt\nnew file\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+hello\n context\n-gone\n\\ No newline at end of file\n"))
        val kinds = vm.uiState.changes!!.patch!!.lines.map { it.kind }
        assertEquals(listOf(DiffLineKind.META, DiffLineKind.META, DiffLineKind.META, DiffLineKind.META, DiffLineKind.HUNK,
            DiffLineKind.ADD, DiffLineKind.CONTEXT, DiffLineKind.DEL, DiffLineKind.NOTE), kinds)
        vm.closeChangedFile()
        assertNull(vm.uiState.changes!!.openPath)
        vm.closeChanges()
        assertNull(vm.uiState.changes)
    }

    @Test
    fun `huge patches are capped with a note`() {
        val patch = buildString { append("@@ -1 +1 @@\n"); repeat(5000) { append("+line $it\n") } }
        val lines = GitFramesParsing.diffLines(patch, maxLines = 100)
        assertEquals(101, lines.size)
        assertEquals(DiffLineKind.NOTE, lines.last().kind)
    }

    @Test
    fun `session push and PR finishes report what happened`() {
        val vm = vm()
        vm.finishSession("p1", "s1", "pr")
        assertTrue("s1" in vm.uiState.finishing)
        vm.handleFrame("git.session.finish", JSONObject().put("ok", true).put("projectId", "p1").put("sessionId", "s1").put("action", "pr")
            .put("branch", "pa/x").put("pr", JSONObject().put("number", 12).put("url", "https://github.com/o/r/pull/12")))
        assertFalse("s1" in vm.uiState.finishing)
        assertEquals("Saved to GitHub. Pull request #12 is open.", vm.uiState.notice)
        vm.handleFrame("git.session.finish", JSONObject().put("ok", true).put("projectId", "p1").put("sessionId", "s2").put("action", "push").put("branch", "pa/y").put("remote", "origin"))
        assertEquals("Saved to origin as pa/y", vm.uiState.notice)
        vm.handleFrame("git.session.finish", JSONObject().put("ok", false).put("projectId", "p1").put("sessionId", "s3").put("action", "pr").put("pushed", true)
            .put("error", "NO_GITHUB_ACCOUNT: connect GitHub"))
        assertEquals("Saved, but the pull request failed: Connect GitHub under Settings › Connections & abilities › Git accounts to open pull requests.", vm.uiState.notice)
    }
}
