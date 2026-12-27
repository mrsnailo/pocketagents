package com.pocketagents.ui

import org.json.JSONObject

/**
 * Activity sentences for the git/GitHub tools (G3/G4): "Pushed 3 commits to origin/pa/…",
 * "Opened PR #12", "Pulled 2 commits". Counts come from the call's result detail (JSON, or
 * the one-line text push/PR return); arguments name files, branches and refs.
 */
internal object GitSentences {
    fun isGitTool(tool: String): Boolean = tool.startsWith("git_") || tool.startsWith("github_")

    fun phrase(tool: String, call: ToolCall, args: JSONObject?, running: Boolean): String {
        fun pick(present: String, past: String) = if (running) present else past
        val result = if (running || call.status == ToolStatus.ERROR) null else resultObject(call)
        val text = listOfNotNull(call.detail, call.result).joinToString("\n")
        return when (tool) {
            "git_status" -> pick("Checking the repository status", "Checked the repository status")
            "git_log" -> pick("Reading the commit history", "Read the commit history")
            "git_diff" -> {
                val files = result?.optJSONArray("files")?.length()
                if (files != null) "Reviewed changes in ${count(files, "file")}" else pick("Reviewing changes", "Reviewed changes")
            }
            "git_show" -> {
                val ref = args?.optString("ref")?.takeIf { it.isNotBlank() }?.let(::shortRef) ?: "HEAD"
                val path = args?.optString("path")?.takeIf { it.isNotBlank() }?.let(::clipPath)
                if (path != null) pick("Reading $path at $ref", "Read $path at $ref") else pick("Reading commit $ref", "Read commit $ref")
            }
            "git_branch_list" -> pick("Listing branches", "Listed branches")
            "git_read_file" -> args?.optString("path")?.takeIf { it.isNotBlank() }?.let(::clipPath)
                ?.let { pick("Reading $it", "Read $it") } ?: pick("Reading a file", "Read a file")
            "git_list_files" -> {
                val where = args?.optString("path")?.takeIf { it.isNotBlank() && it != "." }?.let(::clipPath)
                if (where != null) pick("Listing files in $where", "Listed files in $where") else pick("Listing the project files", "Listed the project files")
            }
            "git_write_file" -> args?.optString("path")?.takeIf { it.isNotBlank() }?.let(::clipPath)
                ?.let { pick("Writing $it", "Wrote $it") } ?: pick("Writing a file", "Wrote a file")
            "git_add" -> {
                val paths = buildList {
                    args?.optString("filepath")?.takeIf { it.isNotBlank() }?.let(::add)
                    args?.optJSONArray("paths")?.let { a -> for (i in 0 until a.length()) a.optString(i).takeIf { it.isNotBlank() }?.let(::add) }
                }
                val what = when (paths.size) {
                    0 -> "changes"
                    1 -> clipPath(paths[0])
                    else -> count(paths.size, "file")
                }
                pick("Staging $what", "Staged $what")
            }
            "git_commit" -> {
                val subject = args?.optString("message")?.lineSequence()?.firstOrNull()?.trim()?.takeIf { it.isNotBlank() }
                if (subject != null) pick("Committing “${clip(subject)}”", "Committed “${clip(subject)}”") else pick("Committing", "Committed")
            }
            "git_branch_create" -> args?.optString("name")?.takeIf { it.isNotBlank() }
                ?.let { pick("Creating branch $it", "Created branch $it") } ?: pick("Creating a branch", "Created a branch")
            "git_checkout" -> args?.optString("branch")?.takeIf { it.isNotBlank() }
                ?.let { pick("Switching to $it", "Switched to $it") } ?: pick("Switching branches", "Switched branches")
            "git_fetch" -> {
                val remote = remoteOf(args)
                val updated = result?.optJSONArray("updated")?.length()
                when {
                    running -> "Fetching from $remote"
                    updated == 0 -> "Fetched from $remote · nothing new"
                    else -> "Fetched from $remote"
                }
            }
            "git_pull" -> {
                val outcome = result?.optString("outcome")
                when {
                    running -> "Pulling from ${remoteOf(args)}"
                    outcome == "fast_forward" -> "Pulled ${count(result.optInt("commits", 0), "commit")}"
                    outcome == "up_to_date" || outcome == "local_ahead" -> "Already up to date"
                    else -> "Pulled from ${remoteOf(args)}"
                }
            }
            "git_push" -> {
                val pushed = PUSHED.find(text)
                when {
                    running -> "Pushing to ${remoteOf(args)}"
                    pushed != null -> "Pushed ${count(pushed.groupValues[1].toInt(), "commit")} to ${clipBranch(pushed.groupValues[2])}"
                    result != null && result.has("pushed") ->
                        "Pushed ${count(result.optInt("pushed"), "commit")} to ${clipBranch("${result.optString("remote")}/${result.optString("branch")}")}"
                    else -> "Pushed to ${remoteOf(args)}"
                }
            }
            "git_merge_session" -> {
                val commits = result?.optInt("commits", -1) ?: -1
                val base = result?.optString("baseBranch")?.takeIf { it.isNotBlank() } ?: "the default branch"
                when {
                    running -> "Merging the session branch"
                    commits > 0 -> "Merged ${count(commits, "commit")} into $base"
                    else -> "Merged the session branch"
                }
            }
            "github_pr_create" -> {
                val number = PR_NUMBER.find(text)?.groupValues?.get(1) ?: result?.optInt("number", 0)?.takeIf { it > 0 }?.toString()
                if (running) "Opening a pull request" else number?.let { "Opened PR #$it" } ?: "Opened a pull request"
            }
            "github_pr_list" -> pick("Listing pull requests", "Listed pull requests")
            "github_pr_status" -> {
                val number = args?.optInt("number", 0)?.takeIf { it > 0 }
                if (number != null) pick("Checking PR #$number", "Checked PR #$number") else pick("Checking the pull request", "Checked the pull request")
            }
            "git_remote_list" -> pick("Listing remotes", "Listed remotes")
            "git_remote_set" -> {
                val name = args?.optString("name")?.takeIf { it.isNotBlank() } ?: "origin"
                pick("Setting remote $name", "Set remote $name")
            }
            "github_repo_list" -> pick("Listing your GitHub repositories", "Listed your GitHub repositories")
            else -> {
                val human = tool.replace('_', ' ')
                pick("Using $human", "Used $human")
            }
        }
    }

    private val PUSHED = Regex("""Pushed (\d+) commits? to (\S+?)\.?(\s|$)""")
    private val PR_NUMBER = Regex("""PR #(\d+)""")

    private fun remoteOf(args: JSONObject?): String = args?.optString("remote")?.takeIf { it.isNotBlank() } ?: "origin"

    private fun resultObject(call: ToolCall): JSONObject? {
        for (text in listOfNotNull(call.detail, call.result)) {
            val trimmed = text.trim()
            if (!trimmed.startsWith("{")) continue
            try {
                return JSONObject(trimmed)
            } catch (_: Exception) {
                /* truncated detail */
            }
        }
        return null
    }

    private fun count(n: Int, word: String) = if (n == 1) "1 $word" else "$n ${word}s"

    private fun shortRef(ref: String): String = if (Regex("^[0-9a-f]{12,}$").matches(ref)) ref.take(7) else clip(ref)

    private fun clip(text: String): String = if (text.length > 40) text.take(39).trimEnd() + "…" else text

    /** Long paths keep their tail: `…/ui/projects/ProjectsScreen.kt`. */
    private fun clipPath(path: String): String = if (path.length <= 40) path else "…" + path.takeLast(39)

    /** Very long branch names are cut at the end. */
    private fun clipBranch(branch: String): String = if (branch.length <= 48) branch else branch.take(47) + "…"
}
