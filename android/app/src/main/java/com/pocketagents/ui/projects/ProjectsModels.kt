package com.pocketagents.ui.projects

import org.json.JSONObject

/** A clone job as reported by `git.progress` / `projects.clone.list` (runtime clone.ts). */
data class CloneJob(
    val jobId: String,
    val projectId: String,
    val name: String,
    val state: String,
    val phase: String,
    val percent: Int,
    val overallPercent: Int,
    val receivedBytes: Long,
    val error: String? = null,
    val errorCode: String? = null,
) {
    val isRunning: Boolean get() = state == "running"
}

data class DirtyCounts(
    val staged: Int = 0,
    val modified: Int = 0,
    val untracked: Int = 0,
    val conflicted: Int = 0,
    val total: Int = 0,
)

data class SessionWork(
    val sessionId: String,
    val agentId: String,
    val branch: String,
    val status: String,
    val live: Boolean,
    val ahead: Int,
    val dirty: Int,
    val baseBranch: String = "",
    val lastUsedAt: Long = 0,
    /** Files that differ from the default branch, committed or not. */
    val filesChanged: Int = 0,
    /** Bytes the worktree folder takes on the phone (0 when parked). */
    val sizeBytes: Long = 0,
)

/** One branch named by a "clear finished and idle" preview or result. */
data class ClearedBranch(val sessionId: String, val branch: String)

/** `projects.worktrees.clear`: what a cleanup would do, shown before the owner confirms. */
data class ClearPlan(
    val projectId: String,
    val removed: List<ClearedBranch> = emptyList(),
    val parked: List<ClearedBranch> = emptyList(),
    val loading: Boolean = true,
    val working: Boolean = false,
    val error: String? = null,
) {
    val isEmpty: Boolean get() = removed.isEmpty() && parked.isEmpty()
}

/** `projects.gitState` (runtime service.ts ProjectGitState). */
data class ProjectGitState(
    val projectId: String,
    val isRepo: Boolean,
    val localMissing: Boolean,
    val cloning: Boolean,
    val remoteUrl: String?,
    val host: String?,
    val defaultBranch: String?,
    val branch: String?,
    val detached: Boolean,
    val unborn: Boolean,
    val upstream: String?,
    val ahead: Int?,
    val behind: Int?,
    val dirty: DirtyCounts,
    val lastFetchAt: Long?,
    val sessions: List<SessionWork>,
    val unmergedSessions: Int,
    val storageBytes: Long?,
    val error: String?,
    /** Chat worktrees whose folder exists, and how many may exist at once. */
    val liveWorktrees: Int = 0,
    val maxLiveWorktrees: Int = 5,
)

data class GithubRepo(
    val owner: String,
    val name: String,
    val fullName: String,
    val isPrivate: Boolean,
    val defaultBranch: String?,
    val description: String?,
)

/** Pure JSON → model parsing for the git project frames (unit-tested). */
object ProjectsParsing {
    private fun JSONObject.str(key: String): String? =
        if (isNull(key)) null else optString(key, "").takeIf { it.isNotEmpty() }

    private fun JSONObject.intOrNull(key: String): Int? = if (has(key) && !isNull(key)) optInt(key) else null

    private fun JSONObject.longOrNull(key: String): Long? = if (has(key) && !isNull(key)) optLong(key) else null

    fun cloneJob(o: JSONObject): CloneJob? {
        val jobId = o.str("jobId") ?: return null
        return CloneJob(
            jobId = jobId,
            projectId = o.optString("projectId", ""),
            name = o.optString("name", ""),
            state = o.optString("state", "running"),
            phase = o.optString("phase", "queued"),
            percent = o.optInt("percent", 0).coerceIn(0, 100),
            overallPercent = o.optInt("overallPercent", 0).coerceIn(0, 100),
            receivedBytes = o.optLong("receivedBytes", 0),
            error = o.str("error"),
            errorCode = o.str("errorCode"),
        )
    }

    fun gitState(o: JSONObject): ProjectGitState {
        val status = o.optJSONObject("status")
        val dirty = status?.optJSONObject("dirty")
        val sessions = mutableListOf<SessionWork>()
        val arr = o.optJSONArray("sessions")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val s = arr.optJSONObject(i) ?: continue
                sessions += SessionWork(
                    sessionId = s.optString("sessionId", ""),
                    agentId = s.optString("agentId", ""),
                    branch = s.optString("branch", ""),
                    status = s.optString("status", "active"),
                    live = s.optBoolean("live", false),
                    ahead = s.optInt("ahead", 0),
                    dirty = s.optInt("dirty", 0),
                    baseBranch = s.optString("baseBranch", ""),
                    lastUsedAt = s.optLong("lastUsedAt", 0),
                    // Older runtimes do not send the count; fall back to what is known.
                    filesChanged = if (s.has("filesChanged")) s.optInt("filesChanged", 0) else s.optInt("dirty", 0),
                    sizeBytes = s.optLong("sizeBytes", 0),
                )
            }
        }
        return ProjectGitState(
            projectId = o.optString("projectId", ""),
            isRepo = o.optBoolean("isRepo", false),
            localMissing = o.optBoolean("localMissing", false),
            cloning = o.optBoolean("cloning", false),
            remoteUrl = o.str("remoteUrl"),
            host = o.str("host"),
            defaultBranch = o.str("defaultBranch"),
            branch = status?.str("branch"),
            detached = status?.optBoolean("detached", false) ?: false,
            unborn = status?.optBoolean("unborn", false) ?: false,
            upstream = status?.str("upstream"),
            ahead = status?.intOrNull("ahead"),
            behind = status?.intOrNull("behind"),
            dirty = DirtyCounts(
                staged = dirty?.optInt("staged", 0) ?: 0,
                modified = dirty?.optInt("modified", 0) ?: 0,
                untracked = dirty?.optInt("untracked", 0) ?: 0,
                conflicted = dirty?.optInt("conflicted", 0) ?: 0,
                total = dirty?.optInt("total", 0) ?: 0,
            ),
            lastFetchAt = o.longOrNull("lastFetchAt"),
            sessions = sessions,
            unmergedSessions = o.optInt("unmergedSessions", 0),
            storageBytes = o.longOrNull("storageBytes"),
            error = o.str("error"),
            liveWorktrees = if (o.has("liveWorktrees")) o.optInt("liveWorktrees", 0) else sessions.count { it.live },
            maxLiveWorktrees = o.optInt("maxLiveWorktrees", 5).coerceAtLeast(1),
        )
    }

    fun clearedBranches(arr: org.json.JSONArray?): List<ClearedBranch> {
        if (arr == null) return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val branch = o.str("branch") ?: return@mapNotNull null
            ClearedBranch(o.optString("sessionId", ""), branch)
        }
    }

    fun githubRepo(o: JSONObject): GithubRepo? {
        val owner = o.str("owner") ?: return null
        val name = o.str("name") ?: return null
        return GithubRepo(
            owner = owner,
            name = name,
            fullName = o.str("fullName") ?: "$owner/$name",
            isPrivate = o.optBoolean("private", false),
            defaultBranch = o.str("defaultBranch"),
            description = o.str("description"),
        )
    }
}

/** Display helpers shared by the card, the progress row and the notification. */
object ProjectsFormat {
    fun bytes(bytes: Long): String = when {
        bytes >= 1L shl 30 -> String.format(java.util.Locale.US, "%.1f GB", bytes / (1L shl 30).toDouble())
        bytes >= 1L shl 20 -> String.format(java.util.Locale.US, "%.1f MB", bytes / (1L shl 20).toDouble())
        bytes >= 1L shl 10 -> "${bytes shr 10} KB"
        else -> "$bytes B"
    }

    fun phaseLabel(phase: String): String = when (phase) {
        "queued", "connecting" -> "Connecting"
        "enumerating", "counting", "compressing" -> "Preparing"
        "receiving" -> "Downloading"
        "resolving" -> "Indexing"
        "checkout" -> "Checking out files"
        "finalizing" -> "Finishing"
        "done" -> "Done"
        else -> phase.replaceFirstChar { it.uppercase() }
    }

    /** Owner-facing explanation for a clone failure code. */
    fun cloneError(code: String?, fallback: String?): String = when (code) {
        "CLONE_TOO_LARGE" -> "Repository is larger than the clone limit. Nothing was kept."
        "CLONE_AUTH_FAILED" -> "Access denied. Connect the account under Settings › Connections & abilities › Git accounts, or check the URL."
        "CLONE_NOT_FOUND" -> "Repository not found. Private repositories need a connected account."
        "CLONE_BRANCH_NOT_FOUND" -> "That branch does not exist."
        "CLONE_NETWORK" -> "No connection to the host. Check the network and retry."
        "CLONE_TLS" -> "The host's certificate is not trusted."
        "CLONE_TIMEOUT" -> "The clone took too long and was stopped."
        "CLONE_NO_SPACE" -> "Not enough storage on the phone."
        "CLONE_CANCELLED" -> "Clone cancelled."
        else -> fallback?.takeIf { it.isNotBlank() } ?: "Clone failed."
    }

    /** One-line git summary for a project card, e.g. "main · ↑1 ↓2 · 3 changed". */
    fun summary(state: ProjectGitState): String {
        if (state.localMissing) return "Local copy deleted"
        if (!state.isRepo) return "No repository"
        val parts = mutableListOf<String>()
        parts += when {
            state.unborn -> "${state.branch ?: "main"} · no commits"
            state.detached -> "detached HEAD"
            else -> state.branch ?: "unknown branch"
        }
        if (state.upstream != null && (state.ahead != null || state.behind != null)) {
            val ahead = state.ahead ?: 0
            val behind = state.behind ?: 0
            parts += if (ahead == 0 && behind == 0) "up to date" else "↑$ahead ↓$behind"
        }
        parts += if (state.dirty.total == 0) "clean" else "${state.dirty.total} changed"
        return parts.joinToString(" · ")
    }

    /** Accessible description of the ahead/behind arrows. */
    fun aheadBehindDescription(state: ProjectGitState): String? {
        if (state.upstream == null) return null
        return "${state.ahead ?: 0} commits ahead, ${state.behind ?: 0} behind ${state.upstream}"
    }

    /** Parse "owner/repo", "github.com/owner/repo" or a GitHub https URL. */
    fun parseGithubRepo(input: String): Pair<String, String>? {
        val trimmed = input.trim().removeSuffix("/").removeSuffix(".git")
        val path = trimmed
            .removePrefix("https://")
            .removePrefix("github.com/")
            .removePrefix("www.github.com/")
        val parts = path.split('/')
        if (parts.size != 2) return null
        val (owner, repo) = parts
        val ownerOk = Regex("^[A-Za-z0-9][A-Za-z0-9-]{0,38}$").matches(owner)
        val repoOk = Regex("^[A-Za-z0-9._-]{1,100}$").matches(repo) && repo != "." && repo != ".."
        return if (ownerOk && repoOk) owner to repo else null
    }
}

/** One commit in a push preview or ask (`{oid, subject}`). */
data class CommitLine(val oid: String, val subject: String)

/** `projects.push.preview` plan (runtime remote.ts PushPlan). */
data class PushPreview(
    val projectId: String,
    val remote: String,
    val remoteUrl: String,
    val branch: String,
    val headOid: String,
    val remoteOid: String?,
    val commitCount: Int,
    val commits: List<CommitLine>,
    val isDefaultBranch: Boolean,
) {
    val upToDate: Boolean get() = remoteOid == headOid
}

/** One changed file in the Changes view. */
data class ChangedFile(
    val path: String,
    val oldPath: String?,
    /** A, M, D, R, C, T, U, or ? for untracked. */
    val status: String,
    val additions: Int?,
    val deletions: Int?,
    val binary: Boolean,
) {
    val untracked: Boolean get() = status == "?"
}

enum class DiffLineKind { META, HUNK, ADD, DEL, CONTEXT, NOTE }

data class DiffLine(val kind: DiffLineKind, val text: String)

/** A file's unified diff, split into typed lines for colouring. */
data class FilePatch(
    val path: String,
    val lines: List<DiffLine>,
    val binary: Boolean,
    val truncated: Boolean,
)

/** Changes view state: the file list of a project/session, optionally one open file. */
data class ChangesState(
    val projectId: String,
    val sessionId: String? = null,
    val label: String = "",
    val files: List<ChangedFile> = emptyList(),
    val additions: Int = 0,
    val deletions: Int = 0,
    val truncated: Boolean = false,
    val loading: Boolean = true,
    val error: String? = null,
    /** Open file (path) and its patch once loaded. */
    val openPath: String? = null,
    val patch: FilePatch? = null,
    val patchLoading: Boolean = false,
    val patchError: String? = null,
)

/** Parsing for the G3/G4 project frames (unit-tested). */
object GitFramesParsing {
    private fun JSONObject.str(key: String): String? =
        if (!has(key) || isNull(key)) null else optString(key, "").takeIf { it.isNotEmpty() }

    fun commits(arr: org.json.JSONArray?): List<CommitLine> {
        if (arr == null) return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            CommitLine(o.optString("oid", ""), o.optString("subject", ""))
        }
    }

    fun pushPreview(projectId: String, plan: JSONObject): PushPreview? {
        val branch = plan.str("branch") ?: return null
        val head = plan.str("headOid") ?: return null
        return PushPreview(
            projectId = projectId,
            remote = plan.str("remote") ?: "origin",
            remoteUrl = plan.str("remoteUrl").orEmpty(),
            branch = branch,
            headOid = head,
            remoteOid = plan.str("remoteOid"),
            commitCount = plan.optInt("commitCount", 0),
            commits = commits(plan.optJSONArray("commits")),
            isDefaultBranch = plan.optBoolean("isDefaultBranch", false),
        )
    }

    /** Tracked files from `files` plus untracked names from `untracked` (status `?`). */
    fun changedFiles(payload: JSONObject): List<ChangedFile> {
        val out = mutableListOf<ChangedFile>()
        payload.optJSONArray("files")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val path = o.str("path") ?: continue
                out += ChangedFile(
                    path = path,
                    oldPath = o.str("oldPath"),
                    status = o.str("status") ?: "M",
                    additions = if (o.has("additions") && !o.isNull("additions")) o.optInt("additions") else null,
                    deletions = if (o.has("deletions") && !o.isNull("deletions")) o.optInt("deletions") else null,
                    binary = o.optBoolean("binary", false),
                )
            }
        }
        payload.optJSONArray("untracked")?.let { arr ->
            for (i in 0 until arr.length()) {
                val path = arr.optString(i).takeIf { it.isNotBlank() } ?: continue
                out += ChangedFile(path, null, "?", null, null, false)
            }
        }
        return out
    }

    /** Split a unified diff into typed lines (capped so huge patches stay scrollable). */
    fun diffLines(patch: String, maxLines: Int = 4000): List<DiffLine> {
        val lines = patch.split('\n').let { if (it.lastOrNull() == "") it.dropLast(1) else it }
        val out = ArrayList<DiffLine>(minOf(lines.size, maxLines) + 1)
        var inHunk = false
        for (line in lines) {
            if (out.size >= maxLines) {
                out += DiffLine(DiffLineKind.NOTE, "… ${lines.size - maxLines} more lines not shown")
                break
            }
            val kind = when {
                line.startsWith("@@") -> { inHunk = true; DiffLineKind.HUNK }
                line.startsWith("diff --git") -> { inHunk = false; DiffLineKind.META }
                !inHunk -> if (line.startsWith("Binary files") || line.startsWith("Binary file")) DiffLineKind.NOTE else DiffLineKind.META
                line.startsWith("+") -> DiffLineKind.ADD
                line.startsWith("-") -> DiffLineKind.DEL
                line.startsWith("\\") -> DiffLineKind.NOTE
                else -> DiffLineKind.CONTEXT
            }
            out += DiffLine(kind, line)
        }
        return out
    }

    fun filePatch(payload: JSONObject): FilePatch = FilePatch(
        path = payload.optString("path", ""),
        lines = diffLines(payload.optString("patch", "")),
        binary = payload.optBoolean("binary", false),
        truncated = payload.optBoolean("truncated", false),
    )

    /** Owner-facing text for a pull/push/finish failure code. */
    fun gitError(code: String?, reason: String?): String {
        val c = code ?: reason?.let { Regex("^([A-Z][A-Z0-9_]+)").find(it)?.groupValues?.get(1) }
        return when (c) {
            "PULL_DIVERGED" -> "Local and remote history have diverged. Nothing was changed; merge or rebase outside the app."
            "PULL_BLOCKED_BY_LOCAL_CHANGES" -> "Uncommitted changes would be overwritten. Nothing was changed."
            "NO_UPSTREAM" -> "This branch has no upstream to pull from."
            "DETACHED_HEAD" -> "The checkout is not on a branch."
            "PUSH_REJECTED_NON_FAST_FORWARD" -> "The remote has commits you don't have. Pull first; force push is never used."
            "PUSH_REJECTED_PROTECTED" -> "The remote refused the push (protected branch or server rule)."
            "PUSH_CONTEXT_CHANGED" -> "The branch changed since you reviewed it. Review the push again."
            "GIT_AUTH_REQUIRED" -> "The remote needs credentials. Connect the account under Settings › Connections & abilities › Git accounts."
            "GIT_PERMISSION_DENIED" -> "The connected account cannot write to this repository."
            "GIT_REMOTE_NOT_FOUND" -> "The remote repository was not found, or the account cannot see it."
            "GIT_NETWORK" -> "No connection to the remote host. Check the network and retry."
            "GIT_TIMEOUT" -> "The remote took too long to answer."
            "NO_REMOTE" -> "This repository has no remote."
            "REMOTE_NOT_HTTPS" -> "Only HTTPS remotes are supported."
            "NOTHING_TO_PUSH" -> "Nothing to push."
            "GITHUB_UNSUPPORTED_HOST" -> "Pull requests are only supported for GitHub repositories."
            "NO_GITHUB_ACCOUNT" -> "Connect GitHub under Settings › Connections & abilities › Git accounts to open pull requests."
            "SESSION_UNCOMMITTED_CHANGES" -> "Some files still have unsaved edits. Ask the agent to finish, or discard."
            "LOCAL_COPY_MISSING" -> "The local copy was deleted."
            "NO_SESSION_WORKTREE", "BRANCH_MISSING" -> "These changes were already kept or discarded."
            "MAIN_CHECKOUT_DIRTY" -> "The project checkout has uncommitted changes. Commit or discard them first."
            "MAIN_CHECKOUT_NOT_ON_DEFAULT_BRANCH" -> "The project checkout is not on its default branch."
            else -> reason?.takeIf { it.isNotBlank() }?.substringAfter(": ")?.replaceFirstChar { it.uppercase() } ?: "Something went wrong."
        }
    }
}
