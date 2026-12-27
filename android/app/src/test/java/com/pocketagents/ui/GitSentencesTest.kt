package com.pocketagents.ui

import com.pocketagents.R
import org.junit.Assert.assertEquals
import org.junit.Test

class GitSentencesTest {
    private fun call(name: String, args: String? = null, status: ToolStatus = ToolStatus.DONE, result: String? = null, detail: String? = null) =
        ToolCall(name = name, status = status, result = result, detail = detail, argumentsText = args)

    private fun sentence(c: ToolCall) = ActivitySentences.sentence(c)

    @Test
    fun `push reads the pushed count and target from the result text`() {
        assertEquals("Pushing to origin", sentence(call("git_push", status = ToolStatus.RUNNING)))
        assertEquals("Pushed 3 commits to origin/pa/reviewer/1a2b-fix",
            sentence(call("git_push", detail = "ok: true\nPushed 3 commits to origin/pa/reviewer/1a2b-fix.")))
        assertEquals("Pushed 1 commit to origin/pa/x",
            sentence(call("git_push", detail = "ok: true\nPushed 1 commit to origin/pa/x.")))
        assertEquals("Couldn't push to origin", sentence(call("git_push", status = ToolStatus.ERROR)))
        assertEquals(R.drawable.ms_arrow_upward, ActivitySentences.iconFor(call("git_push")))
    }

    @Test
    fun `pull request, merge and pull use their results`() {
        assertEquals("Opened PR #12", sentence(call("github_pr_create", detail = "ok: true\nOpened PR #12: https://github.com/o/r/pull/12")))
        assertEquals("Opening a pull request", sentence(call("github_pr_create", status = ToolStatus.RUNNING)))
        assertEquals("Merged 2 commits into main",
            sentence(call("git_merge_session", detail = """{"ok":true,"mergeKind":"fast_forward","commits":2,"baseBranch":"main"}""")))
        assertEquals("Pulled 4 commits", sentence(call("git_pull", detail = """{"ok":true,"outcome":"fast_forward","commits":4}""")))
        assertEquals("Already up to date", sentence(call("git_pull", detail = """{"ok":true,"outcome":"up_to_date","commits":0}""")))
        assertEquals("Fetched from origin · nothing new", sentence(call("git_fetch", detail = """{"ok":true,"remote":"origin","updated":[]}""")))
        assertEquals(R.drawable.ms_merge, ActivitySentences.iconFor(call("github_pr_create")))
        assertEquals(R.drawable.ms_arrow_downward, ActivitySentences.iconFor(call("git_pull")))
    }

    @Test
    fun `file and commit steps name what they touched`() {
        assertEquals("Wrote notes/plan.md", sentence(call("git_write_file", args = """{"path":"notes/plan.md","content":"x"}""")))
        assertEquals("Staged notes/plan.md", sentence(call("git_add", args = """{"filepath":"notes/plan.md"}""")))
        assertEquals("Staged 3 files", sentence(call("git_add", args = """{"paths":["a","b","c"]}""")))
        assertEquals("Committed “Add plan notes”", sentence(call("git_commit", args = """{"message":"Add plan notes\n\nbody"}""")))
        assertEquals("Committing “Add plan notes”", sentence(call("git_commit", args = """{"message":"Add plan notes"}""", status = ToolStatus.RUNNING)))
        assertEquals("Couldn't commit “Add plan notes”", sentence(call("git_commit", args = """{"message":"Add plan notes"}""", status = ToolStatus.ERROR)))
        assertEquals("Reviewed changes in 2 files", sentence(call("git_diff", detail = """{"files":[{"path":"a"},{"path":"b"}],"patch":""}""")))
        assertEquals("Read commit 1a2b3c4", sentence(call("git_show", args = """{"ref":"1a2b3c4d5e6f7a8b"}""")))
        assertEquals("Switched to pa/x/topic", sentence(call("git_checkout", args = """{"branch":"pa/x/topic"}""")))
    }

    @Test
    fun `coded errors read as their code`() {
        assertEquals("Nothing to push", ActivitySentences.trailing(call("git_push", status = ToolStatus.ERROR, result = "NOTHING_TO_PUSH: ORIGIN/PA/X IS ALREADY AT ABC")))
        assertEquals("Push default branch blocked",
            ActivitySentences.trailing(call("git_push", status = ToolStatus.ERROR, result = """{"ok":false,"error":"PUSH_DEFAULT_BRANCH_BLOCKED: pushing to main is off"}""")))
    }
}
