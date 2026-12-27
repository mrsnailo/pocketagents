package com.pocketagents.ui.projects

import android.content.Context
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.ProjectItem
import com.pocketagents.ui.readBridgeConfig
import com.pocketagents.ui.runOnMainThread
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService

/** Which Add-project form is showing (null = the chooser). */
enum class AddProjectMode { GITHUB, URL, EMPTY_REPO, NOTES }

data class ProjectsUiState(
    val projects: List<ProjectItem> = emptyList(),
    val gitStates: Map<String, ProjectGitState> = emptyMap(),
    /** Clone jobs by job id; running ones show a progress row. */
    val cloneJobs: Map<String, CloneJob> = emptyMap(),
    val isAddSheetOpen: Boolean = false,
    val addMode: AddProjectMode? = null,
    /** GitHub picker: null until the first `github.repos.list` reply. */
    val githubRepos: List<GithubRepo>? = null,
    val githubAccountRef: String? = null,
    /** True when the runtime has a GitHub App token with no installed repos. */
    val githubNoAppRepos: Boolean = false,
    /** True when the runtime has no GitHub account → URL entry only. */
    val githubUnavailable: Boolean = false,
    val githubLoading: Boolean = false,
    val githubError: String? = null,
    val submitting: Boolean = false,
    val formError: String? = null,
    /** Short owner-facing notice (snackbar). */
    val notice: String? = null,
    val noticeId: Long = 0,
    val connected: Boolean = false,
    /** Projects with a Pull in flight. */
    val pulling: Set<String> = emptySet(),
    /** Projects whose push preview is loading. */
    val pushPreviewLoading: Set<String> = emptySet(),
    /** Push confirmation (commit list) awaiting the owner. */
    val pushPreview: PushPreview? = null,
    val pushing: Boolean = false,
    /** Sessions with a finish (merge/push/PR/discard) in flight. */
    val finishing: Set<String> = emptySet(),
    /** Changes view (file list → per-file diff); null when closed. */
    val changes: ChangesState? = null,
    /** "Clear finished and idle" preview awaiting the owner; null when closed. */
    val clear: ClearPlan? = null,
)

/**
 * Bridge-backed model for the Projects screen: project list + git state cards, the Add
 * project sheet (GitHub picker, URL clone, empty repo, notes) and clone progress. The
 * runtime owns all state; this only mirrors frames.
 */
class ProjectsViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
    private val notifier: CloneNotifier?,
) {
    private var _uiState = ProjectsUiState()
    val uiState: ProjectsUiState get() = _uiState
    private val observers = mutableListOf<(ProjectsUiState) -> Unit>()
    private val io: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private var githubQuery = ""
    private var reconnectPending = false

    fun observeState(listener: (ProjectsUiState) -> Unit) {
        runOnMainThread {
            observers.add(listener)
            listener(_uiState)
        }
    }

    private fun update(fn: (ProjectsUiState) -> ProjectsUiState) {
        _uiState = fn(_uiState)
        val snapshot = _uiState
        observers.forEach { it(snapshot) }
    }

    fun connect(lifecycleOwner: LifecycleOwner? = null) {
        lifecycleOwner?.lifecycle?.addObserver(object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) = disconnect()
        })
        val existing = transport
        if (existing != null) {
            runOnMainThread {
                wire(existing)
                existing.connect()
            }
            return
        }
        io.execute {
            val (port, token) = readBridgeConfig(context)
            runOnMainThread {
                val client = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                transport = client
                wire(client)
                client.connect()
            }
        }
    }

    private fun wire(client: BridgeTransport) {
        client.onReady = {
            runOnMainThread {
                if (transport !== client) return@runOnMainThread
                update { it.copy(connected = true) }
                refresh()
            }
        }
        client.onMessage = { type, payload, _ -> runOnMainThread { handleFrame(type, payload) } }
        client.onError = { _, _, retryable ->
            // A non-retryable error (e.g. a stale token after a runtime restart) closes the
            // client; reconnect with freshly read bridge credentials.
            runOnMainThread { if (!retryable) scheduleReconnect(client) }
        }
        client.onDisconnected = {
            runOnMainThread {
                update { it.copy(connected = false) }
                scheduleReconnect(client)
            }
        }
    }

    /** Replace a dropped client with one built from the current bridge_auth.json. */
    private fun scheduleReconnect(old: BridgeTransport) {
        if (context == null || reconnectPending || io.isShutdown || transport !== old) return
        reconnectPending = true
        io.schedule({
            val (port, token) = readBridgeConfig(context)
            runOnMainThread {
                reconnectPending = false
                if (transport !== old) return@runOnMainThread
                old.onDisconnected = null
                old.onError = null
                old.disconnect()
                val client = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                transport = client
                wire(client)
                client.connect()
            }
        }, 2, java.util.concurrent.TimeUnit.SECONDS)
    }

    fun disconnect() {
        val current = transport
        transport = null
        current?.onDisconnected = null
        current?.disconnect()
        io.shutdownNow()
    }

    private fun send(type: String, payload: JSONObject = JSONObject()) {
        transport?.send(type, payload)
    }

    /** Reload projects, clone jobs and git state cards. */
    fun refresh() {
        send("projects.list")
        send("projects.clone.list")
    }

    fun refreshGitState(projectId: String) {
        send("projects.gitState", JSONObject().put("projectId", projectId))
    }

    // ---- Add project sheet ----

    fun openAddSheet() = update { it.copy(isAddSheetOpen = true, addMode = null, formError = null, submitting = false) }

    fun closeAddSheet() = update { it.copy(isAddSheetOpen = false, addMode = null, formError = null, submitting = false) }

    fun chooseMode(mode: AddProjectMode?) {
        update { it.copy(addMode = mode, formError = null) }
        if (mode == AddProjectMode.GITHUB) searchGithub(githubQuery)
    }

    fun searchGithub(query: String) {
        githubQuery = query
        update { it.copy(githubLoading = true, githubError = null) }
        send("github.repos.list", JSONObject().put("query", query))
    }

    fun cloneGithub(owner: String, repo: String, branch: String?) {
        val payload = JSONObject()
            .put("github", JSONObject().put("owner", owner).put("repo", repo))
        branch?.trim()?.takeIf { it.isNotEmpty() }?.let { payload.put("branch", it) }
        _uiState.githubAccountRef?.let { payload.put("accountRef", it) }
        submitClone(payload)
    }

    fun cloneUrl(url: String, branch: String?, name: String?) {
        val trimmed = url.trim()
        if (!trimmed.startsWith("https://")) {
            update { it.copy(formError = "Use an https:// address. SSH and http are not supported.") }
            return
        }
        if (Regex("^https://[^/]*@").containsMatchIn(trimmed)) {
            update { it.copy(formError = "Remove the user name or token from the URL. Sign in under Settings › Connections & abilities › Git accounts instead.") }
            return
        }
        val payload = JSONObject().put("url", trimmed)
        branch?.trim()?.takeIf { it.isNotEmpty() }?.let { payload.put("branch", it) }
        name?.trim()?.takeIf { it.isNotEmpty() }?.let { payload.put("name", it) }
        // A connected account for github.com is offered automatically for its URLs.
        if (trimmed.startsWith("https://github.com/")) _uiState.githubAccountRef?.let { payload.put("accountRef", it) }
        submitClone(payload)
    }

    private fun submitClone(payload: JSONObject) {
        update { it.copy(submitting = true, formError = null) }
        send("projects.clone", payload)
    }

    fun createProject(name: String, type: String, initialCommit: Boolean) {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) {
            update { it.copy(formError = "Enter a project name.") }
            return
        }
        update { it.copy(submitting = true, formError = null) }
        val payload = JSONObject().put("name", trimmed).put("type", type)
        if (type == "git_repo" && initialCommit) payload.put("initialCommit", true)
        send("projects.create", payload)
    }

    fun cancelClone(jobId: String) = send("projects.clone.cancel", JSONObject().put("jobId", jobId))

    fun deleteLocal(projectId: String) =
        send("projects.deleteLocal", JSONObject().put("projectId", projectId).put("confirm", true))

    fun finishSession(projectId: String, sessionId: String, action: String) {
        update { it.copy(finishing = it.finishing + sessionId) }
        send("git.session.finish", JSONObject().put("projectId", projectId).put("sessionId", sessionId).put("action", action))
    }

    // ---- Clear finished and idle worktrees (preview, then confirm) ----

    fun openClear(projectId: String) {
        update { it.copy(clear = ClearPlan(projectId = projectId)) }
        send("projects.worktrees.clear", JSONObject().put("projectId", projectId))
    }

    fun confirmClear() {
        val plan = _uiState.clear ?: return
        if (plan.loading || plan.working || plan.isEmpty) return
        update { it.copy(clear = plan.copy(working = true, error = null)) }
        send("projects.worktrees.clear", JSONObject().put("projectId", plan.projectId).put("confirm", true))
    }

    fun closeClear() = update { it.copy(clear = null) }

    // ---- Pull / Push (owner-initiated: no agent approval; push is confirmed here) ----

    fun pull(projectId: String) {
        if (projectId in _uiState.pulling) return
        update { it.copy(pulling = it.pulling + projectId) }
        send("projects.pull", JSONObject().put("projectId", projectId))
    }

    /** Ask the runtime what a push would send; the confirmation sheet shows it. */
    fun previewPush(projectId: String) {
        if (projectId in _uiState.pushPreviewLoading) return
        update { it.copy(pushPreviewLoading = it.pushPreviewLoading + projectId) }
        send("projects.push.preview", JSONObject().put("projectId", projectId))
    }

    /** Push exactly the previewed tip (the runtime refuses if the branch moved). */
    fun confirmPush() {
        val preview = _uiState.pushPreview ?: return
        update { it.copy(pushing = true) }
        send("projects.push", JSONObject().put("projectId", preview.projectId).put("headOid", preview.headOid))
    }

    fun dismissPush() = update { it.copy(pushPreview = null, pushing = false) }

    // ---- Changes view ----

    fun openChanges(projectId: String, sessionId: String? = null) {
        update { it.copy(changes = ChangesState(projectId = projectId, sessionId = sessionId)) }
        val payload = JSONObject().put("projectId", projectId)
        sessionId?.let { payload.put("sessionId", it) }
        send("projects.diff", payload)
    }

    fun openChangedFile(file: ChangedFile) {
        val changes = _uiState.changes ?: return
        update { it.copy(changes = changes.copy(openPath = file.path, patch = null, patchLoading = true, patchError = null)) }
        val payload = JSONObject().put("projectId", changes.projectId).put("path", file.path)
        changes.sessionId?.let { payload.put("sessionId", it) }
        file.oldPath?.let { payload.put("oldPath", it) }
        if (file.untracked) payload.put("untracked", true)
        send("projects.diff.file", payload)
    }

    fun closeChangedFile() = update { state -> state.copy(changes = state.changes?.copy(openPath = null, patch = null, patchLoading = false, patchError = null)) }

    fun closeChanges() = update { it.copy(changes = null) }

    fun consumeNotice(id: Long) {
        if (_uiState.noticeId == id) update { it.copy(notice = null) }
    }

    private fun notice(text: String) = update { it.copy(notice = text, noticeId = it.noticeId + 1) }

    // ---- Frames ----

    fun handleFrame(type: String, payload: JSONObject) {
        if (handleGitFrame(type, payload)) return
        when (type) {
            "projects.list" -> {
                val items = mutableListOf<ProjectItem>()
                val arr = payload.optJSONArray("projects")
                if (arr != null) for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    items += ProjectItem(
                        id = o.optString("id", ""),
                        name = o.optString("name", ""),
                        type = o.optString("type", "git_repo"),
                        workspaceDir = o.optString("workspaceDir", ""),
                        createdAt = o.optLong("createdAt", 0),
                    )
                }
                update { it.copy(projects = items) }
                items.filter { it.type == "git_repo" }.forEach { refreshGitState(it.id) }
            }
            "projects.gitState" -> {
                if (!payload.optBoolean("ok", false)) return
                val state = payload.optJSONObject("state") ?: return
                val parsed = ProjectsParsing.gitState(state)
                update { it.copy(gitStates = it.gitStates + (parsed.projectId to parsed)) }
            }
            "projects.clone.list" -> {
                val arr = payload.optJSONArray("jobs") ?: return
                val jobs = (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let(ProjectsParsing::cloneJob) }
                update { state -> state.copy(cloneJobs = jobs.filter { it.isRunning }.associateBy { it.jobId }) }
            }
            "projects.clone" -> {
                if (payload.optBoolean("ok", false)) {
                    payload.optJSONObject("job")?.let(ProjectsParsing::cloneJob)?.let { job ->
                        update { it.copy(cloneJobs = it.cloneJobs + (job.jobId to job)) }
                        notifier?.progress(job)
                    }
                    update { it.copy(submitting = false, isAddSheetOpen = false, addMode = null) }
                } else {
                    update { it.copy(submitting = false, formError = payload.optString("reason").ifBlank { "Clone could not start." }) }
                }
            }
            "git.progress" -> {
                val job = ProjectsParsing.cloneJob(payload) ?: return
                update { state ->
                    state.copy(cloneJobs = if (job.isRunning) state.cloneJobs + (job.jobId to job) else state.cloneJobs - job.jobId)
                }
                notifier?.progress(job)
                if (!job.isRunning && job.state != "done") {
                    notice(ProjectsFormat.cloneError(job.errorCode, job.error))
                }
            }
            "projects.cloned" -> {
                if (payload.optBoolean("ok", false)) {
                    val name = payload.optJSONObject("project")?.optString("name").orEmpty()
                    notice(if (name.isNotBlank()) "Cloned $name" else "Clone finished")
                    send("projects.list")
                }
            }
            "projects.created" -> {
                if (payload.optBoolean("ok", false)) {
                    val repoError = payload.optString("repoError").takeIf { it.isNotBlank() }
                    update { it.copy(submitting = false, isAddSheetOpen = false, addMode = null) }
                    notice(repoError?.let { "Project created, but git setup failed: $it" } ?: "Project created")
                    send("projects.list")
                } else if (_uiState.submitting) {
                    update { it.copy(submitting = false, formError = payload.optString("reason").ifBlank { "Could not create the project." }) }
                }
            }
            "projects.deleteLocal" -> {
                val projectId = payload.optString("projectId")
                if (payload.optBoolean("ok", false)) {
                    notice("Local copy deleted")
                    if (projectId.isNotBlank()) refreshGitState(projectId)
                } else {
                    notice(deleteError(payload.optString("reason")))
                }
            }
            "github.repos.list" -> {
                if (payload.optBoolean("ok", false)) {
                    val arr = payload.optJSONArray("repos")
                    val repos = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let(ProjectsParsing::githubRepo) }
                    val noAppRepos = payload.optString("emptyReason") == "NO_APP_REPOS"
                    update {
                        it.copy(githubRepos = repos, githubLoading = false, githubUnavailable = false,
                            githubNoAppRepos = noAppRepos,
                            githubAccountRef = payload.optString("accountRef").takeIf { ref -> ref.isNotBlank() })
                    }
                } else {
                    val reason = payload.optString("reason")
                    update {
                        it.copy(githubLoading = false, githubRepos = null,
                            githubUnavailable = reason == "NO_GITHUB_ACCOUNT",
                            githubNoAppRepos = false,
                            githubAccountRef = if (reason == "NO_GITHUB_ACCOUNT") null else it.githubAccountRef,
                            githubError = reason.takeIf { r -> r.isNotBlank() && r != "NO_GITHUB_ACCOUNT" })
                    }
                }
            }
            // Deleting a chat removes its branch and worktree (R1b).
            "sessions.changed" -> payload.optString("projectId").takeIf { it.isNotBlank() }?.let(::refreshGitState)
            "git.session.finish" -> {
                val projectId = payload.optString("projectId")
                payload.optString("sessionId").takeIf { it.isNotBlank() }?.let { sid -> update { it.copy(finishing = it.finishing - sid) } }
                if (payload.optBoolean("ok", false)) {
                    val branch = payload.optString("branch")
                    val pr = payload.optJSONObject("pr")
                    val into = _uiState.gitStates[projectId]?.defaultBranch ?: "the default branch"
                    val commits = payload.optInt("commits", 0)
                    notice(when {
                        payload.optString("action") == "pr" && pr != null -> "Saved to GitHub. Pull request #${pr.optInt("number")} is open."
                        payload.optString("action") == "push" -> "Saved to ${payload.optString("remote").ifBlank { "origin" }} as $branch"
                        payload.optString("mergeKind") == "fast_forward" || payload.optString("mergeKind") == "merge_commit" ->
                            if (commits > 0) "Kept. The changes are in $into." else "Kept."
                        payload.optString("mergeKind") == "nothing_to_merge" -> "Nothing to keep; cleaned up"
                        else -> "Discarded this chat's changes"
                    })
                } else {
                    notice(finishError(payload))
                }
                if (projectId.isNotBlank()) refreshGitState(projectId)
            }
        }
    }

    private fun handleGitFrame(type: String, payload: JSONObject): Boolean {
        val projectId = payload.optString("projectId")
        val ok = payload.optBoolean("ok", false)
        val failure = { GitFramesParsing.gitError(payload.optString("code").ifBlank { null }, payload.optString("reason")) }
        when (type) {
            "projects.pull" -> {
                update { it.copy(pulling = it.pulling - projectId) }
                if (ok) {
                    val result = payload.optJSONObject("result")
                    notice(when (result?.optString("outcome")) {
                        "fast_forward" -> result.optInt("commits", 0).let { n -> "Pulled ${if (n == 1) "1 commit" else "$n commits"} into ${result.optString("branch")}" }
                        "local_ahead" -> "Up to date; you have commits to push"
                        else -> "Already up to date"
                    })
                } else {
                    notice(failure())
                }
                if (projectId.isNotBlank()) refreshGitState(projectId)
            }
            "projects.push.preview" -> {
                update { it.copy(pushPreviewLoading = it.pushPreviewLoading - projectId) }
                val preview = if (ok) payload.optJSONObject("plan")?.let { GitFramesParsing.pushPreview(projectId, it) } else null
                when {
                    !ok -> notice(failure())
                    preview == null -> notice("Could not read what would be pushed.")
                    preview.upToDate || preview.commitCount == 0 -> notice("Nothing to push: ${preview.remote}/${preview.branch} is up to date")
                    else -> update { it.copy(pushPreview = preview) }
                }
            }
            "projects.push" -> {
                update { it.copy(pushing = false, pushPreview = null) }
                if (ok) {
                    val n = payload.optInt("pushed", 0)
                    notice(if (payload.optBoolean("upToDate", false)) "Already up to date"
                        else "Pushed ${if (n == 1) "1 commit" else "$n commits"} to ${payload.optString("remote")}/${payload.optString("branch")}")
                } else {
                    notice(failure())
                }
                if (projectId.isNotBlank()) refreshGitState(projectId)
            }
            "projects.worktrees.clear" -> {
                val plan = _uiState.clear?.takeIf { it.projectId == projectId } ?: return true
                val removed = ProjectsParsing.clearedBranches(payload.optJSONArray("removed"))
                val parked = ProjectsParsing.clearedBranches(payload.optJSONArray("parked"))
                when {
                    !ok -> update { it.copy(clear = plan.copy(loading = false, working = false, error = failure())) }
                    payload.optBoolean("applied", false) -> {
                        update { it.copy(clear = null) }
                        notice(BranchesFormat.clearedNotice(removed.size, parked.size))
                        refreshGitState(projectId)
                    }
                    else -> update { it.copy(clear = plan.copy(removed = removed, parked = parked, loading = false, error = null)) }
                }
            }
            "projects.diff" -> {
                val current = _uiState.changes ?: return true
                val sessionId = payload.optString("sessionId").ifBlank { null }
                if (current.projectId != projectId || current.sessionId != sessionId) return true
                update {
                    it.copy(changes = if (ok) current.copy(
                        loading = false,
                        label = payload.optString("label"),
                        files = GitFramesParsing.changedFiles(payload),
                        additions = payload.optInt("additions", 0),
                        deletions = payload.optInt("deletions", 0),
                        truncated = payload.optBoolean("truncated", false),
                    ) else current.copy(loading = false, error = failure()))
                }
            }
            "projects.diff.file" -> {
                val current = _uiState.changes ?: return true
                if (current.projectId != projectId || current.openPath == null) return true
                if (ok && payload.optString("path") != current.openPath) return true
                update {
                    it.copy(changes = if (ok) current.copy(patch = GitFramesParsing.filePatch(payload), patchLoading = false)
                        else current.copy(patchLoading = false, patchError = failure()))
                }
            }
            else -> return false
        }
        return true
    }

    private fun deleteError(reason: String): String = when {
        reason.startsWith("PROJECT_ACTIVE") -> "Switch to another project before deleting this one's local copy."
        reason.startsWith("WORKSPACE_NOT_MANAGED") -> "This project uses a folder PocketAgents did not create; it was not deleted."
        else -> reason.ifBlank { "Could not delete the local copy." }
    }

    private fun finishError(payload: JSONObject): String {
        val error = payload.optString("error")
        val conflicts = payload.optJSONArray("conflicts")
        return when {
            error.startsWith("MERGE_CONFLICT") && conflicts != null ->
                "Merge conflict in ${(0 until conflicts.length()).joinToString(", ") { conflicts.optString(it) }}. Nothing changed."
            error.startsWith("SESSION_UNCOMMITTED_CHANGES") -> "Some files still have unsaved edits. Ask the agent to finish, or discard."
            error.startsWith("MAIN_CHECKOUT_DIRTY") -> "The project checkout has uncommitted changes."
            payload.optBoolean("pushed", false) -> "Saved, but the pull request failed: ${GitFramesParsing.gitError(null, error)}"
            error.isBlank() -> payload.optString("reason").takeIf { it.isNotBlank() }?.let { GitFramesParsing.gitError(payload.optString("code").ifBlank { null }, it) } ?: "Could not finish the session."
            else -> GitFramesParsing.gitError(null, error)
        }
    }

    companion object {
        @JvmStatic
        fun create(context: Context): ProjectsViewModel =
            ProjectsViewModel(null, context, CloneNotifier(context.applicationContext))

        @JvmStatic
        fun createForTest(transport: BridgeTransport): ProjectsViewModel = ProjectsViewModel(transport, null, null)
    }
}
