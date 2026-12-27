package com.pocketagents.ui.backup

import org.json.JSONArray
import org.json.JSONObject

/**
 * Settings › Backup & restore (docs/workspace-backup-spec.md "Settings UI"). The runtime
 * owns the format and every check; this file only turns its frames into screen state.
 */

/** Sections in the order the export screen lists them (runtime ids). */
val BACKUP_SECTIONS = listOf(
    "agents", "settings", "providers", "skills", "mcp", "budgets", "projects", "schedules", "chats", "memory", "appPrefs",
)

/** Off unless the owner turns them on (spec table "Default"). */
val BACKUP_DEFAULT_OFF = setOf("chats", "memory", "keys")

fun sectionLabel(id: String): String = when (id) {
    "agents" -> "Agents"
    "settings" -> "Model groups and app settings"
    "providers" -> "Providers"
    "skills" -> "Skills"
    "mcp" -> "MCP servers"
    "budgets" -> "Budgets"
    "projects" -> "Projects and their files"
    "schedules" -> "Schedules"
    "chats" -> "Chats"
    "memory" -> "Memory"
    "appPrefs" -> "App preferences"
    "keys" -> "Keys"
    else -> id
}

fun sectionNote(id: String): String? = when (id) {
    "providers" -> "No keys"
    "mcp" -> "No secrets"
    "appPrefs" -> "Theme, chat and writing assist"
    else -> null
}

/** "18.2 MB", "12 KB". */
fun formatBytes(bytes: Long): String = when {
    bytes <= 0 -> "0 KB"
    bytes >= 1_048_576 -> String.format(java.util.Locale.US, "%.1f MB", bytes / 1_048_576.0)
    else -> "${maxOf(1L, (bytes + 1023) / 1024)} KB"
}

data class PickItem(val id: String, val name: String, val detail: String? = null)

data class BackupEstimate(
    val bytes: Map<String, Long>,
    val counts: Map<String, Int>,
    val projects: List<PickItem>,
    val agents: List<PickItem>,
    val projectBytes: Map<String, Long>,
)

sealed interface ExportPhase {
    data object Idle : ExportPhase
    data object Picking : ExportPhase
    data class Running(val done: Int, val total: Int) : ExportPhase
    data class Copying(val stagingId: String, val bytes: Long) : ExportPhase
    data class Done(val bytes: Long, val savedAs: String, val withKeys: Boolean, val warnings: List<String>) : ExportPhase
    data class Failed(val message: String) : ExportPhase
}

data class ImportPreview(
    val appVersion: String,
    val createdAt: String,
    val totalBytes: Long,
    val sections: List<Pair<String, Int>>,
    val keysPresent: Boolean,
    val keyCount: Int,
    val warnings: List<String>,
    val clashes: Int,
)

data class ImportSummaryUi(
    val mode: String,
    val added: Map<String, Int>,
    val renamed: List<String>,
    val todo: List<TodoItem>,
    val keysImported: List<String>,
    val warnings: List<String>,
    val undoUntil: Long?,
)

data class TodoItem(val id: String, val text: String)

sealed interface ImportPhase {
    data object Idle : ImportPhase
    data object Copying : ImportPhase
    data object Checking : ImportPhase
    data class Preview(val preview: ImportPreview) : ImportPhase
    data object Running : ImportPhase
    data class Done(val summary: ImportSummaryUi) : ImportPhase
    data class Failed(val message: String) : ImportPhase
}

data class BackupUiState(
    val connection: String = "connecting",
    val estimate: BackupEstimate? = null,
    val sections: Map<String, Boolean> = BACKUP_SECTIONS.associateWith { it !in BACKUP_DEFAULT_OFF },
    /** Null means every project/agent. */
    val pickedProjects: Set<String>? = null,
    val pickedAgents: Set<String>? = null,
    val includeKeys: Boolean = false,
    val export: ExportPhase = ExportPhase.Idle,
    val import: ImportPhase = ImportPhase.Idle,
    val importStagingId: String? = null,
    val importFileName: String? = null,
    val importOff: Set<String> = emptySet(),
    val mode: String = "merge",
    val useSettings: Boolean = false,
    val skipKeys: Boolean = false,
    val passphraseError: String? = null,
    val progress: Pair<Int, Int>? = null,
    val undoUntil: Long? = null,
    val undoing: Boolean = false,
    val message: String? = null,
    /** The preview on screen when Import was tapped (shown again after a wrong passphrase). */
    val previewBeforeApply: ImportPhase.Preview? = null,
) {
    val busy: Boolean get() = export is ExportPhase.Running || export is ExportPhase.Copying || import is ImportPhase.Running || import is ImportPhase.Copying || import is ImportPhase.Checking || undoing
}

/** Pure frame → state transitions (unit-tested without Android). */
object BackupReducer {
    fun reduce(s: BackupUiState, type: String, p: JSONObject): BackupUiState = when (type) {
        "workspace.backup.estimated" -> if (!p.optBoolean("ok")) s.copy(message = p.optString("message", "Could not read the workspace.")) else s.copy(estimate = parseEstimate(p))
        "workspace.backup.status" -> s.copy(undoUntil = p.optJSONObject("undo")?.optLong("expiresAt")?.takeIf { it > 0 })
        "workspace.export.progress", "workspace.import.progress" -> s.copy(progress = p.optInt("done") to p.optInt("total"))
        "workspace.exported" -> if (p.optBoolean("ok")) {
            s.copy(export = ExportPhase.Copying(p.optString("stagingId"), p.optLong("bytes")), progress = null)
        } else {
            s.copy(export = ExportPhase.Failed(p.optString("message", "Export failed.")), progress = null)
        }
        "workspace.import.inspected" -> if (p.optBoolean("ok")) {
            s.copy(import = ImportPhase.Preview(parsePreview(p.optJSONObject("preview") ?: JSONObject())), importOff = emptySet(), skipKeys = false, passphraseError = null, mode = "merge")
        } else {
            s.copy(import = ImportPhase.Failed(p.optString("message", "This backup can't be imported.") + " Nothing was changed."), importStagingId = null)
        }
        "workspace.import.applied" -> applied(s, p)
        "workspace.backup.undone" -> if (p.optBoolean("ok")) s.copy(undoing = false, undoUntil = null, message = "The workspace from before the restore is back.")
            else s.copy(undoing = false, message = p.optString("message", "Undo failed."))
        else -> s
    }

    private fun applied(s: BackupUiState, p: JSONObject): BackupUiState {
        if (!p.optBoolean("ok")) {
            val reason = p.optString("reason")
            if ((reason == "PASSPHRASE_MISMATCH" || reason == "PASSPHRASE_REQUIRED") && s.previewBeforeApply != null) {
                // Nothing was written; the staging file is still there, so the owner can retry or skip keys.
                return s.copy(import = s.previewBeforeApply, passphraseError = "Passphrase does not match", progress = null)
            }
            val tail = if (reason == "ROLLBACK_INCOMPLETE") "" else " Nothing was changed."
            return s.copy(import = ImportPhase.Failed(p.optString("message", "Import failed.") + tail), importStagingId = null, progress = null)
        }
        val summary = p.optJSONObject("summary") ?: JSONObject()
        val keys = p.optJSONObject("keys")
        val undo = p.optJSONObject("undo")?.optLong("expiresAt")?.takeIf { it > 0 }
        return s.copy(
            import = ImportPhase.Done(parseSummary(summary, keys, undo)),
            importStagingId = null, progress = null, passphraseError = null, previewBeforeApply = null,
            undoUntil = undo ?: s.undoUntil,
        )
    }

    fun parseEstimate(p: JSONObject): BackupEstimate {
        val bytes = p.optJSONObject("bytes")?.let { o -> o.keys().asSequence().associateWith { o.optLong(it) } }.orEmpty()
        val counts = p.optJSONObject("counts")?.let { o -> o.keys().asSequence().associateWith { o.optInt(it) } }.orEmpty()
        val projects = p.optJSONArray("projects").objects().map {
            PickItem(it.optString("id"), it.optString("name"), "${projectType(it.optString("type"))} · ${formatBytes(it.optLong("bytes"))}")
        }
        val projectBytes = p.optJSONArray("projects").objects().associate { it.optString("id") to it.optLong("bytes") }
        val agents = p.optJSONArray("agents").objects().map { PickItem(it.optString("id"), it.optString("name")) }
        return BackupEstimate(bytes, counts, projects, agents, projectBytes)
    }

    fun parsePreview(p: JSONObject): ImportPreview {
        val format = p.optJSONObject("format") ?: JSONObject()
        val sections = p.optJSONObject("sections")?.let { o ->
            (BACKUP_SECTIONS + "keys").filter { o.has(it) }.map { it to (o.optJSONObject(it)?.optInt("count") ?: 0) }
        }.orEmpty()
        val keys = p.optJSONObject("keys") ?: JSONObject()
        val warnings = p.optJSONArray("warnings").objects().map { it.optString("message") }.filter { it.isNotBlank() }
        val clashes = (p.optJSONArray("agents").objects() + p.optJSONArray("projects").objects() + p.optJSONArray("skills").objects() + p.optJSONArray("mcp").objects())
            .count { it.optBoolean("clash") }
        return ImportPreview(
            appVersion = format.optString("appVersion"), createdAt = format.optString("createdAt"), totalBytes = p.optLong("totalBytes"),
            sections = sections.filter { it.first != "keys" }, keysPresent = keys.optBoolean("present"), keyCount = keys.optInt("count"),
            warnings = warnings, clashes = clashes,
        )
    }

    fun parseSummary(summary: JSONObject, keys: JSONObject?, undoUntil: Long?): ImportSummaryUi {
        val added = summary.optJSONObject("added")?.let { o -> o.keys().asSequence().associateWith { o.optInt(it) } }.orEmpty()
        val renamed = summary.optJSONArray("renamed").objects().map { "\"${it.optString("from")}\" was added as \"${it.optString("to")}\"" }
        val review = summary.optJSONObject("review") ?: JSONObject()
        val skills = review.optJSONArray("skills").objects().size
        val mcp = review.optJSONArray("mcp").objects().size
        val paused = summary.optInt("pausedSchedules")
        val todoIds = summary.optJSONArray("todo").strings()
        val todo = buildList {
            if (skills > 0) add(TodoItem("review_skills", "Review ${plural(skills, "skill")} before turning ${if (skills == 1) "it" else "them"} on"))
            if (mcp > 0) add(TodoItem("review_mcp", "Review ${plural(mcp, "MCP server")} before turning ${if (mcp == 1) "it" else "them"} on"))
            if (paused > 0) add(TodoItem("paused_schedules", "${plural(paused, "schedule")} arrived paused"))
            if ("git_sign_in" in todoIds) add(TodoItem("git_sign_in", "Sign in to GitHub again"))
            if ("writing_assist_accessibility" in todoIds) add(TodoItem("writing_assist_accessibility", "Turn on Writing assist in Accessibility"))
            if ("remote_access_pairing" in todoIds) add(TodoItem("remote_access_pairing", "Pair your computer again in Remote access"))
        }
        val keyNames = (keys?.optJSONArray("providers").strings() + keys?.optJSONArray("runtime").strings())
        return ImportSummaryUi(
            mode = summary.optString("mode", "merge"), added = added, renamed = renamed, todo = todo,
            keysImported = keyNames, warnings = summary.optJSONArray("warnings").strings(), undoUntil = undoUntil,
        )
    }

    private fun projectType(type: String) = when (type) { "git_repo" -> "Git project"; "single_file" -> "Document"; else -> "Notes only" }
    private fun plural(n: Int, one: String) = "$n ${if (n == 1) one else "${one}s"}"
}

internal fun JSONArray?.objects(): List<JSONObject> = this?.let { a -> (0 until a.length()).mapNotNull { a.optJSONObject(it) } }.orEmpty()
internal fun JSONArray?.strings(): List<String> = this?.let { a -> (0 until a.length()).mapNotNull { a.opt(it) as? String } }.orEmpty()

/** "4 agents, 3 projects, 1 skill". */
fun addedLine(added: Map<String, Int>): String {
    val names = linkedMapOf(
        "agents" to ("agent" to "agents"), "projects" to ("project" to "projects"), "skills" to ("skill" to "skills"),
        "mcp" to ("MCP server" to "MCP servers"), "budgets" to ("budget" to "budgets"), "schedules" to ("schedule" to "schedules"),
        "sessions" to ("chat" to "chats"), "notes" to ("note" to "notes"), "settings" to ("setting" to "settings"), "providers" to ("provider" to "providers"),
    )
    return names.filter { (added[it.key] ?: 0) > 0 }.map { (k, n) -> val c = added[k]!!; "$c ${if (c == 1) n.first else n.second}" }.joinToString(", ")
}
