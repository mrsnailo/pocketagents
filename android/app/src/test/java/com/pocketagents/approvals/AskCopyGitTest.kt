package com.pocketagents.approvals

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AskCopyGitTest {
    private fun commits(n: Int) = JSONArray().apply {
        for (i in 1..n) put(JSONObject().put("oid", "abcdef$i".padEnd(40, '0')).put("subject", "Commit $i"))
    }

    @Test
    fun `push ask shows the runtime sentence, the remote, a count chip and the commit list`() {
        val payload = JSONObject()
            .put("remote", "origin").put("branch", "pa/reviewer/1a2b-fix")
            .put("remoteUrl", "https://github.com/octo/demo.git")
            .put("commitCount", 3).put("commits", commits(3)).put("agentName", "Code Reviewer")
        val text = AskCopy.describe("git_push", "git_push", "Code Reviewer wants to push 3 commits to origin/pa/reviewer/1a2b-fix", payload, null)
        assertEquals("Code Reviewer wants to push 3 commits to origin/pa/reviewer/1a2b-fix", text.title)
        assertEquals("github.com/octo/demo · Never forced", text.detail)
        assertEquals("3 commits", text.chip)
        assertEquals(listOf("abcdef1 Commit 1", "abcdef2 Commit 2", "abcdef3 Commit 3"), text.lines)
        // Raw kinds/tool names are never a label on git cards.
        assertNull(AskCopy.kindLabel("git_push", "git_push"))
    }

    @Test
    fun `push ask without a runtime summary builds its own sentence and caps long lists`() {
        val payload = JSONObject().put("branch", "pa/x").put("commitCount", 9).put("commits", commits(7))
        val text = AskCopy.describe("git_push", "git_push", "", payload, "Coder")
        assertEquals("Coder wants to push 9 commits to origin/pa/x", text.title)
        assertEquals(6, text.lines.size)
        assertEquals("and 4 more", text.lines.last())
    }

    @Test
    fun `merge, pull request and sync asks read as sentences`() {
        val merge = AskCopy.describe("git_merge", "git_merge_session", "Coder wants to merge 1 commit from pa/x into main",
            JSONObject().put("branch", "pa/x").put("baseBranch", "main").put("commitCount", 1).put("commits", commits(1)), "Coder")
        assertEquals("pa/x → main in the project checkout", merge.detail)
        assertEquals("1 commit", merge.chip)
        val pr = AskCopy.describe("github_pr", "github_pr_create", "Coder wants to open a pull request on octo/demo: “Fix”",
            JSONObject().put("owner", "octo").put("repo", "demo").put("head", "pa/x").put("base", "main").put("commitCount", 2), "Coder")
        assertEquals("pa/x → main on octo/demo", pr.detail)
        val sync = AskCopy.describe("git_sync", "git_fetch", "", JSONObject().put("remote", "origin").put("host", "github.com"), "Coder")
        assertEquals("Coder wants to fetch and pull from origin (github.com)", sync.title)
        assertTrue(sync.detail!!.contains("Nothing is pushed"))
    }

    @Test
    fun `git notifications use the runtime prompt as the question`() {
        val payload = JSONObject().put("branch", "pa/x").put("commitCount", 2).put("commits", commits(2))
        val (title, body) = AskCopy.notification("git_push", "git_push", "Coder wants to push 2 commits to origin/pa/x", payload, "Coder",
            prompt = "Let Coder push 2 commits to origin/pa/x?")
        assertEquals("Let Coder push 2 commits to origin/pa/x?", title)
        assertEquals("2 commits · abcdef1 Commit 1", body)
    }

    @Test
    fun `write_file, add, commit, branch_create and checkout asks read as kind human sentences`() {
        val write = AskCopy.describe("git_write_file", "git_write_file", "", JSONObject().put("path", "README.md"), "Code Reviewer")
        assertEquals("Code Reviewer wants to edit README.md", write.title)
        assertNull(AskCopy.kindLabel("git_write_file", "git_write_file"))

        val add = AskCopy.describe("git_add", "git_add", "", JSONObject().put("fileCount", 2).put("files", JSONArray().put("file1.kt").put("file2.kt")), "Code Reviewer")
        assertEquals("Code Reviewer wants to stage 2 files", add.title)
        assertEquals(listOf("file1.kt", "file2.kt"), add.lines)
        assertEquals("2 files", add.chip)

        val commit = AskCopy.describe("git_commit", "git_commit", "", JSONObject().put("message", "Add hello line").put("files", JSONArray().put("README.md")), "Code Reviewer")
        assertEquals("Code Reviewer wants to commit “Add hello line”", commit.title)
        assertEquals(listOf("README.md"), commit.lines)

        val branch = AskCopy.describe("git_branch_create", "git_branch_create", "", JSONObject().put("branch", "feat/new"), "Code Reviewer")
        assertEquals("Code Reviewer wants to create branch feat/new", branch.title)

        val checkout = AskCopy.describe("git_checkout", "git_checkout", "", JSONObject().put("branch", "main"), "Code Reviewer")
        assertEquals("Code Reviewer wants to switch to branch main", checkout.title)

        val checkoutDiscard = AskCopy.describe("git_checkout", "git_checkout", "", JSONObject().put("branch", "main").put("discardChanges", true), "Code Reviewer")
        assertEquals("Code Reviewer wants to switch to branch main and discard uncommitted changes", checkoutDiscard.title)
        assertEquals("Destructive", checkoutDiscard.chip)
        assertTrue(checkoutDiscard.detail!!.contains("Discards uncommitted changes"))
    }

    @Test
    fun `remote ask names the remote, the new URL and what it replaces`() {
        val update = AskCopy.describe("git_remote", "git_remote_set", "",
            JSONObject().put("remote", "origin").put("url", "https://github.com/octo/flavorindex-v2.git")
                .put("previousUrl", "https://github.com/octo/old.git").put("action", "update"), "Coder")
        assertEquals("Coder wants to point origin at github.com/octo/flavorindex-v2", update.title)
        assertEquals("Was: github.com/octo/old. Later fetch, pull and push in this project use it with your sign-in.", update.detail)
        val add = AskCopy.describe("git_remote", "git_remote_set", "",
            JSONObject().put("remote", "upstream").put("url", "https://github.com/octo/up.git").put("action", "add"), "Coder")
        assertEquals("Coder wants to add remote upstream: github.com/octo/up", add.title)
        assertTrue(AskCopy.isGitAsk("git_remote"))
        assertNull(AskCopy.kindLabel("git_remote", "git_remote_set"))
        val (title, _) = AskCopy.notification("git_remote", "git_remote_set", "", JSONObject(), "Coder", prompt = "Let Coder point origin at https://github.com/octo/x.git?")
        assertEquals("Let Coder point origin at https://github.com/octo/x.git?", title)
    }
}
