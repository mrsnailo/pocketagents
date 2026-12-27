package com.pocketagents.ui.projects.detail

import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** One file of a project workspace, as listed by `projects.files.list`. */
data class ProjectFile(val path: String, val size: Long, val mtime: Long) {
    val name: String get() = path.substringAfterLast('/')
    val dir: String get() = path.substringBeforeLast('/', "")
}

/** A folder row of the browser: its name, full path and how many direct children it has. */
data class FolderEntry(val name: String, val path: String, val items: Int)

data class FolderListing(val folders: List<FolderEntry>, val files: List<ProjectFile>)

enum class FileKind { CODE, TEXT, MARKDOWN, IMAGE, BINARY }

/** A chat of a project, as listed by `sessions.list`. */
data class ProjectChat(
    val id: String,
    val agentId: String,
    val title: String,
    /** null when the caller does not know it (the chat screen's own list). */
    val messageCount: Int?,
    val lastMessageAt: Long,
    val archived: Boolean,
) {
    fun displayTitle(): String = title.ifBlank { "Untitled chat" }
}

/** The kept git branch of a chat (`sessions.deletePreview` work). */
data class ChatBranch(val branch: String, val ahead: Int, val dirty: Int, val live: Boolean)

data class ChatLoss(
    val sessionId: String,
    val title: String,
    val messages: Int,
    val archived: Boolean,
    val busy: Boolean,
    val work: ChatBranch?,
)

/** What a delete would remove, shown before the owner confirms. */
data class DeletePreview(
    val projectId: String,
    val chats: List<ChatLoss>,
    val messages: Int,
    val commits: Int,
    val uncommitted: Int,
    val busy: Int,
) {
    val deletable: List<ChatLoss> get() = chats.filterNot { it.busy }
}

object ProjectDetailParsing {
    fun file(o: JSONObject): ProjectFile? {
        val path = o.optString("path")
        if (path.isBlank()) return null
        return ProjectFile(path, o.optLong("size", 0), o.optLong("mtime", 0))
    }

    fun chat(o: JSONObject, archivedList: Boolean): ProjectChat? {
        val id = o.optString("id")
        if (id.isBlank()) return null
        return ProjectChat(
            id = id,
            agentId = o.optString("agentId", o.optString("agent_id")),
            title = if (o.isNull("title")) "" else o.optString("title"),
            messageCount = if (o.has("messageCount")) o.optInt("messageCount", 0) else null,
            lastMessageAt = o.optLong("lastMessageAt", o.optLong("last_message_at", o.optLong("startedAt", 0))),
            archived = archivedList || (!o.isNull("archivedAt") && o.optLong("archivedAt", 0) > 0),
        )
    }

    fun deletePreview(o: JSONObject): DeletePreview {
        val arr = o.optJSONArray("sessions")
        val chats = (0 until (arr?.length() ?: 0)).mapNotNull { i ->
            val s = arr?.optJSONObject(i) ?: return@mapNotNull null
            val w = s.optJSONObject("work")
            ChatLoss(
                sessionId = s.optString("sessionId"),
                title = s.optString("title"),
                messages = s.optInt("messages", 0),
                archived = s.optBoolean("archived", false),
                busy = s.optBoolean("busy", false),
                work = w?.let { ChatBranch(it.optString("branch"), it.optInt("ahead", 0), it.optInt("dirty", 0), it.optBoolean("live", false)) },
            )
        }
        val totals = o.optJSONObject("totals")
        return DeletePreview(
            projectId = o.optString("projectId"),
            chats = chats,
            messages = totals?.optInt("messages", 0) ?: chats.sumOf { it.messages },
            commits = totals?.optInt("commits", 0) ?: chats.sumOf { it.work?.ahead ?: 0 },
            uncommitted = totals?.optInt("uncommitted", 0) ?: chats.sumOf { it.work?.dirty ?: 0 },
            busy = totals?.optInt("busy", 0) ?: chats.count { it.busy },
        )
    }
}

object ProjectFilesLogic {
    private val IMAGE_EXT = setOf("png", "jpg", "jpeg", "gif", "webp", "bmp")
    private val MARKDOWN_EXT = setOf("md", "markdown", "mdx")
    private val TEXT_EXT = setOf("txt", "log", "csv", "tsv", "env", "gitignore", "gitattributes", "editorconfig", "lock", "license")
    private val CODE_EXT = setOf(
        "kt", "kts", "java", "js", "jsx", "mjs", "cjs", "ts", "tsx", "py", "rb", "go", "rs", "c", "h", "cc", "cpp", "hpp", "cs", "swift", "php",
        "sh", "bash", "zsh", "fish", "ps1", "sql", "html", "htm", "css", "scss", "less", "xml", "svg", "json", "jsonc", "yaml", "yml", "toml",
        "ini", "cfg", "conf", "gradle", "properties", "dart", "lua", "pl", "r", "scala", "vue", "svelte", "dockerfile", "makefile", "tf", "proto",
    )
    private val BINARY_EXT = setOf(
        "zip", "gz", "tar", "tgz", "bz2", "xz", "7z", "rar", "jar", "apk", "aab", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "ico",
        "mp3", "mp4", "m4a", "mov", "avi", "mkv", "webm", "wav", "ogg", "flac", "ttf", "otf", "woff", "woff2", "so", "dll", "exe", "bin", "class",
        "db", "sqlite", "heic", "tiff", "psd",
    )

    fun extension(path: String): String {
        val name = path.substringAfterLast('/').lowercase(Locale.US)
        val dot = name.lastIndexOf('.')
        return if (dot <= 0) name.removePrefix(".") else name.substring(dot + 1)
    }

    /** Kind by file name; null when only the content can tell (unknown extension). */
    fun kindByName(path: String): FileKind? = when (extension(path)) {
        in IMAGE_EXT -> FileKind.IMAGE
        in MARKDOWN_EXT -> FileKind.MARKDOWN
        in CODE_EXT -> FileKind.CODE
        in TEXT_EXT -> FileKind.TEXT
        in BINARY_EXT -> FileKind.BINARY
        else -> null
    }

    /** A NUL byte in the first bytes means the file is not text. */
    fun looksBinary(bytes: ByteArray, sniff: Int = 8000): Boolean {
        val end = minOf(bytes.size, sniff)
        for (i in 0 until end) if (bytes[i] == 0.toByte()) return true
        return false
    }

    fun mimeType(path: String): String = when (extension(path)) {
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "bmp" -> "image/bmp"
        "svg" -> "image/svg+xml"
        "pdf" -> "application/pdf"
        "zip" -> "application/zip"
        "json" -> "application/json"
        "html", "htm" -> "text/html"
        "csv" -> "text/csv"
        "md", "markdown" -> "text/markdown"
        "mp4" -> "video/mp4"
        "mp3" -> "audio/mpeg"
        else -> if (kindByName(path).let { it == FileKind.CODE || it == FileKind.TEXT }) "text/plain" else "application/octet-stream"
    }

    /** Folders first (by name), then files (by name), for one folder of the tree. */
    fun listFolder(files: List<ProjectFile>, dir: String): FolderListing {
        val prefix = if (dir.isEmpty()) "" else "$dir/"
        val folders = LinkedHashMap<String, MutableSet<String>>()
        val here = mutableListOf<ProjectFile>()
        for (f in files) {
            if (!f.path.startsWith(prefix)) continue
            val rest = f.path.substring(prefix.length)
            val slash = rest.indexOf('/')
            if (slash < 0) here += f
            else folders.getOrPut(rest.substring(0, slash)) { mutableSetOf() }.add(rest.substring(slash + 1).substringBefore('/'))
        }
        return FolderListing(
            folders = folders.map { (name, children) -> FolderEntry(name, prefix + name, children.size) }.sortedBy { it.name.lowercase(Locale.US) },
            files = here.sortedBy { it.name.lowercase(Locale.US) },
        )
    }

    /** Files whose name contains the query (case-insensitive), by name. */
    fun search(files: List<ProjectFile>, query: String): List<ProjectFile> {
        val q = query.trim().lowercase(Locale.US)
        if (q.isEmpty()) return emptyList()
        return files.filter { it.name.lowercase(Locale.US).contains(q) }.sortedBy { it.name.lowercase(Locale.US) }
    }

    /** Breadcrumb segments: (label, folder path), starting at the project root. */
    fun crumbs(projectName: String, dir: String): List<Pair<String, String>> {
        val parts = if (dir.isEmpty()) emptyList() else dir.split('/')
        return listOf(projectName to "") + parts.mapIndexed { i, s -> s to parts.take(i + 1).joinToString("/") }
    }

    fun parentDir(dir: String): String = dir.substringBeforeLast('/', "")
}

object ProjectDetailFormat {
    fun plural(n: Int, one: String, many: String = one + "s"): String = "$n ${if (n == 1) one else many}"

    fun size(bytes: Long): String = when {
        bytes >= 1L shl 30 -> String.format(Locale.US, "%.1f GB", bytes / (1L shl 30).toDouble())
        bytes >= 1L shl 20 -> String.format(Locale.US, "%.1f MB", bytes / (1L shl 20).toDouble())
        bytes >= 1L shl 10 -> "${bytes shr 10} KB"
        else -> "$bytes B"
    }

    /** "Today, 14:02", "Yesterday", "Nov 5" or "Nov 5, 2025". */
    fun date(ms: Long, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): String {
        if (ms <= 0) return "No date"
        val at = Instant.ofEpochMilli(ms).atZone(zone)
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        return when {
            at.toLocalDate() == today -> "Today, " + at.format(DateTimeFormatter.ofPattern("HH:mm", Locale.US))
            at.toLocalDate() == today.minusDays(1) -> "Yesterday"
            at.year == today.year -> at.format(DateTimeFormatter.ofPattern("MMM d", Locale.US))
            else -> at.format(DateTimeFormatter.ofPattern("MMM d, yyyy", Locale.US))
        }
    }

    fun fileMeta(file: ProjectFile, withDir: Boolean = false, now: Long = System.currentTimeMillis()): String = buildString {
        if (withDir && file.dir.isNotEmpty()) append(file.dir).append("/ · ")
        append(size(file.size))
        if (file.mtime > 0) append(" · ").append(date(file.mtime, now))
    }

    fun chatMeta(chat: ProjectChat, now: Long = System.currentTimeMillis()): String = buildString {
        chat.messageCount?.let { append(plural(it, "message")) }
        if (chat.lastMessageAt > 0) append(if (isEmpty()) "" else " · ").append(date(chat.lastMessageAt, now))
        if (chat.archived) append(" · Archived")
    }

    /** " 2 commits not merged and 1 uncommitted file are lost." (empty when nothing is lost). */
    fun lostText(commits: Int, uncommitted: Int): String {
        val parts = buildList {
            if (commits > 0) add("${plural(commits, "commit")} not merged")
            if (uncommitted > 0) add(plural(uncommitted, "uncommitted file"))
        }
        if (parts.isEmpty()) return ""
        val single = parts.size == 1 && (commits == 1 || (commits == 0 && uncommitted == 1))
        return " ${parts.joinToString(" and ")} ${if (single) "is" else "are"} lost."
    }

    /** Names what deleting one chat removes. */
    fun chatLoss(loss: ChatLoss): String {
        if (loss.busy) return "This chat is working right now. Stop it before you delete it."
        val what = buildString {
            append("Removes ").append(plural(loss.messages, "message"))
            loss.work?.let { append(", the branch ").append(it.branch).append(if (it.live) " and its worktree" else "") }
            append('.')
        }
        return what + lostText(loss.work?.ahead ?: 0, loss.work?.dirty ?: 0) + " This cannot be undone."
    }

    /** Names what deleting several chats removes ("older than" bulk delete). */
    fun bulkLoss(preview: DeletePreview): String {
        val list = preview.deletable
        if (list.isEmpty()) return if (preview.busy > 0) "Only chats that are working right now match. Stop them first." else ""
        val risky = list.filter { (it.work?.ahead ?: 0) > 0 || (it.work?.dirty ?: 0) > 0 }
        val branches = list.count { it.work != null }
        return buildString {
            append(plural(list.size, "chat")).append(", ").append(plural(list.sumOf { it.messages }, "message")).append('.')
            if (branches > 0) append(' ').append(plural(branches, "branch", "branches")).append(if (branches == 1) " is" else " are").append(" deleted too.")
            if (risky.isNotEmpty()) append(lostText(risky.sumOf { it.work?.ahead ?: 0 }, risky.sumOf { it.work?.dirty ?: 0 }))
            val archived = list.count { it.archived }
            if (archived > 0) append(" Includes ").append(archived).append(" archived.")
            if (preview.busy > 0) append(' ').append(plural(preview.busy, "chat")).append(" working right now ").append(if (preview.busy == 1) "is" else "are").append(" kept.")
        }
    }

    /** Owner-facing sentence for a refused file or chat request. */
    fun failure(reason: String, message: String?): String = when {
        reason == "PROJECT_TYPE_RESTRICTED" -> "This project keeps notes only and does not hold files."
        reason == "PROJECT_OUTSIDE_WORKSPACES" -> "This project has no folder on this phone."
        reason == "PROJECT_NOT_FOUND" -> "This project no longer exists."
        reason == "NOT_FOUND" -> "The file is no longer there."
        reason == "NOT_A_FILE" -> "This is not a regular file."
        reason == "CONTEXT_DOCUMENT" -> "This file is the project's document and cannot be deleted."
        reason == "SESSION_NOT_FOUND" -> "This chat no longer exists."
        reason == "SESSION_BUSY" -> "The chat is working right now. Stop it first."
        reason == "TITLE_REQUIRED" -> "Enter a name for the chat."
        reason.startsWith("BRANCH_NOT_REMOVED") -> "The chat's branch could not be removed, so the chat was kept."
        else -> message?.takeIf { it.isNotBlank() }?.replaceFirstChar { it.uppercase() } ?: "That did not work. Try again."
    }
}
