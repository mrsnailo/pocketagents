package com.pocketagents.ui.projects

/** Owner-facing text for the Branches tab and the Changes screen (pure, unit-tested). */
object BranchesFormat {
    fun plural(n: Int, one: String, many: String = one + "s"): String = "$n ${if (n == 1) one else many}"

    /** Live worktrees first, then the most recently used. */
    fun sorted(sessions: List<SessionWork>): List<SessionWork> =
        sessions.sortedWith(compareByDescending<SessionWork> { it.live }.thenByDescending { it.lastUsedAt }.thenBy { it.branch })

    fun limitLine(live: Int, max: Int): String = "$live of $max live worktrees"

    fun limitHelp(max: Int): String =
        "A chat that edits files gets its own branch and folder. At $max, merge or discard one before another chat can edit."

    /** "2 files changed · 1 commit · 1 uncommitted", or "Nothing to keep". */
    fun stats(work: SessionWork): String {
        if (work.filesChanged == 0 && work.ahead == 0 && work.dirty == 0) return "Nothing to keep"
        return buildList {
            if (work.filesChanged > 0) add("${plural(work.filesChanged, "file")} changed")
            if (work.ahead > 0) add(plural(work.ahead, "commit"))
            if (work.dirty > 0) add("${work.dirty} uncommitted")
        }.joinToString(" · ")
    }

    /** "5 min ago", "3 h ago", "2 days ago". */
    fun ago(at: Long, now: Long): String {
        if (at <= 0) return "some time ago"
        val minutes = ((now - at).coerceAtLeast(0)) / 60_000
        return when {
            minutes < 1 -> "just now"
            minutes < 60 -> "$minutes min ago"
            minutes < 24 * 60 -> "${minutes / 60} h ago"
            else -> (minutes / (24 * 60)).let { d -> if (d == 1L) "1 day ago" else "$d days ago" }
        }
    }

    /** "Active 3 h ago · 1.2 MB · Live" (a parked branch has no folder, so no size). */
    fun activity(work: SessionWork, now: Long): String = buildList {
        add("Active ${ago(work.lastUsedAt, now)}")
        if (work.live && work.sizeBytes > 0) add(ProjectsFormat.bytes(work.sizeBytes))
        add(if (work.live) "Live" else "Parked")
    }.joinToString(" · ")

    /** Who made the branch: "Fix login · Code Reviewer". */
    fun owner(chatTitle: String?, agentName: String?): String =
        listOfNotNull(chatTitle?.takeIf { it.isNotBlank() } ?: "Untitled chat", agentName?.takeIf { it.isNotBlank() }).joinToString(" · ")

    /** Names what discarding a chat's changes throws away, in plain words. */
    fun discardBody(work: SessionWork, chatTitle: String?): String {
        val what = buildList {
            if (work.filesChanged > 0) add(plural(work.filesChanged, "file") + " changed")
            if (work.dirty > 0) add("${work.dirty} with unsaved edits")
        }.joinToString(", ").ifEmpty { "nothing yet" }
        val who = chatTitle?.takeIf { it.isNotBlank() }?.let { "“$it”" } ?: "this chat"
        return "Throws away what $who changed: $what. Main stays as it is and the chat stays. This cannot be undone."
    }

    /** What "Clear finished and idle" would do; null when there is nothing to clear. */
    fun clearBody(plan: ClearPlan): String? {
        val parts = buildList {
            if (plan.removed.isNotEmpty()) add("removes ${plural(plan.removed.size, "branch", "branches")} with nothing to keep")
            if (plan.parked.isNotEmpty()) {
                add("frees ${plural(plan.parked.size, "idle worktree")} (${if (plan.parked.size == 1) "its" else "their"} commits stay on the branch)")
            }
        }
        if (parts.isEmpty()) return null
        return parts.joinToString(" and ").replaceFirstChar { it.uppercase() } + ". Nothing unmerged is lost."
    }

    fun nothingToClear(idleDays: Int = 7): String =
        "Nothing to clear. Every branch has work to keep and was used in the last $idleDays days."

    /** "Removed 2 branches. Freed 1 worktree" */
    fun clearedNotice(removed: Int, parked: Int): String = buildList {
        if (removed > 0) add("Removed ${plural(removed, "branch", "branches")}")
        if (parked > 0) add("Freed ${plural(parked, "worktree")}")
    }.joinToString(". ").ifEmpty { "Nothing to clear" }

    /** Chat menu line for "This chat's changes": "3 files changed. Review, keep or discard." */
    fun chatMenuLine(work: SessionWork?): String = when {
        work == null || (work.filesChanged == 0 && work.dirty == 0) -> "Nothing changed yet"
        work.filesChanged == 0 -> "${plural(work.dirty, "file")} with unsaved edits"
        else -> "${plural(work.filesChanged, "file")} changed. Review, keep or discard."
    }

    /** Changes summary: "Fix login, Code Reviewer · 1 file with unsaved edits". */
    fun changesSecondary(work: SessionWork, chatTitle: String?, agentName: String?): String {
        val who = listOfNotNull(chatTitle?.takeIf { it.isNotBlank() }, agentName?.takeIf { it.isNotBlank() }).joinToString(", ")
        val unsaved = if (work.dirty > 0) "${plural(work.dirty, "file")} with unsaved edits" else ""
        return listOf(who, unsaved).filter { it.isNotEmpty() }.joinToString(" · ")
    }

    fun uncommittedNote(dirty: Int): String = "${plural(dirty, "file")} with unsaved edits. Ask the agent to finish, or discard."

    /** "Modified · src/app" / "Added, unsaved edits · /" */
    fun fileLine(file: ChangedFile): String {
        val status = if (file.untracked) "Added, unsaved edits" else statusWord(file.status)
        return "$status · ${file.path.substringBeforeLast('/', "").ifEmpty { "/" }}"
    }

    fun statusLetter(file: ChangedFile): String = if (file.untracked) "A" else file.status.take(1).ifEmpty { "M" }

    /** The message put in the composer by "Ask to finish" (the agent reads git words fine). */
    const val ASK_TO_COMMIT = "Commit the uncommitted changes on this branch with a short, clear message."
}
