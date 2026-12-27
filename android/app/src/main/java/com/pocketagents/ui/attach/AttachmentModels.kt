package com.pocketagents.ui.attach

import com.pocketagents.ui.blocks.Block
import com.pocketagents.ui.projects.detail.FileKind
import com.pocketagents.ui.projects.detail.ProjectFilesLogic
import com.pocketagents.ui.projects.transfer.ImportRules
import com.pocketagents.ui.projects.transfer.TransferFormat
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

enum class AttachKind { IMAGE, CODE, FILE }

/** PROJECT = a file already in the project; UPLOAD = copied in from the phone for this message. */
enum class AttachSource { PROJECT, UPLOAD }

enum class AttachStatus { COPYING, READY, FAILED }

/** One file waiting in the composer. [path] is relative to the project folder. */
data class ComposerAttachment(
    val id: String,
    val name: String,
    val path: String,
    val sizeBytes: Long,
    val kind: AttachKind,
    val source: AttachSource,
    val status: AttachStatus = AttachStatus.READY,
    val error: String? = null,
    /** Content URI of a picked photo, for the chip's thumbnail. Never sent. */
    val previewUri: String? = null,
)

data class ProjectFileRef(val path: String, val size: Long) {
    val name: String get() = path.substringAfterLast('/')
}

data class AttachUiState(
    val projectId: String = "",
    val attachments: List<ComposerAttachment> = emptyList(),
    /** Files of the project for the picker and `@name`; null until first loaded. */
    val files: List<ProjectFileRef>? = null,
    val filesLoading: Boolean = false,
    val notice: String? = null,
    val noticeId: Long = 0,
) {
    val copying: Boolean get() = attachments.any { it.status == AttachStatus.COPYING }
    val ready: List<ComposerAttachment> get() = attachments.filter { it.status == AttachStatus.READY }
}

/** Text or files another app shared into PocketAgents. */
data class SharePayload(
    val text: String = "",
    /** Page or message title that came with a link, if any. */
    val title: String = "",
    val uris: List<String> = emptyList(),
    /** Name of the app it came from, when Android tells. */
    val from: String = "",
) {
    val isLink: Boolean get() = uris.isEmpty() && ShareFormat.isLink(text)
    val isEmpty: Boolean get() = text.isBlank() && uris.isEmpty()
}

object ShareFormat {
    const val MAX_TEXT_CHARS = 20_000

    fun isLink(text: String): Boolean {
        val t = text.trim()
        return (t.startsWith("https://") || t.startsWith("http://")) && t.none { it.isWhitespace() }
    }

    /** Builds the payload from a share intent's parts; null when it carries nothing usable. */
    fun payload(text: String?, subject: String?, uris: List<String>, from: String?): SharePayload? {
        val body = text.orEmpty().trim().take(MAX_TEXT_CHARS)
        val files = uris.filter { it.startsWith("content://") }.distinct().take(AttachFormat.MAX_ATTACHMENTS)
        if (body.isEmpty() && files.isEmpty()) return null
        return SharePayload(text = body, title = subject.orEmpty().trim().take(200), uris = files, from = from.orEmpty().trim())
    }

    fun fromLine(payload: SharePayload): String = if (payload.from.isBlank()) "From another app" else "From ${payload.from}"

    fun note(payload: SharePayload, projectName: String): String {
        val base = "Opens the chat with this in your message. Nothing is sent until you tap Send."
        if (payload.uris.isEmpty()) return base
        val what = if (payload.uris.size == 1) "The file is" else "The files are"
        return if (projectName.isBlank()) base else "$base $what copied into $projectName."
    }
}

object AttachFormat {
    const val MAX_ATTACHMENTS = 8
    const val MAX_SUGGESTIONS = 5
    /** Kept out of git: the runtime lists it in the repository's .git/info/exclude. */
    const val UPLOAD_DIR = ".pocketagents/attachments"
    const val TOO_MANY = "A message can carry at most $MAX_ATTACHMENTS files."

    private val MENTION = Regex("(?:^|\\s)@([\\w./-]*)$")
    private val MENTION_TAIL = Regex("(^|\\s)@[\\w./-]*$")

    fun kindOf(name: String): AttachKind = when (ProjectFilesLogic.kindByName(name)) {
        FileKind.IMAGE -> AttachKind.IMAGE
        FileKind.CODE -> AttachKind.CODE
        else -> AttachKind.FILE
    }

    /** The second line of a composer chip. */
    fun chipLine(a: ComposerAttachment): String = when (a.status) {
        AttachStatus.COPYING -> "Copying…"
        AttachStatus.FAILED -> a.error ?: "Could not be copied"
        AttachStatus.READY -> line(a.sizeBytes, a.source == AttachSource.PROJECT)
    }

    fun line(sizeBytes: Long, projectFile: Boolean): String =
        TransferFormat.size(sizeBytes) + if (projectFile) " · project file" else ""

    /** The name being typed after a trailing `@`, or null when the draft does not end in one. */
    fun mentionQuery(draft: String): String? = MENTION.find(draft)?.groupValues?.get(1)

    /** The draft without its trailing `@name`. */
    fun stripMention(draft: String): String = MENTION_TAIL.replace(draft) { it.groupValues[1] }

    fun suggestions(files: List<ProjectFileRef>, query: String): List<ProjectFileRef> {
        val q = query.lowercase()
        return files.asSequence().filter { it.name.lowercase().contains(q) }.take(MAX_SUGGESTIONS).toList()
    }

    /** A file name the runtime accepts as one path segment. */
    fun safeName(name: String): String {
        val cleaned = name.trim().replace(Regex("[\\\\/\\u0000-\\u001f]"), "_").take(120)
        return if (cleaned.isEmpty() || cleaned == "." || cleaned == ".." || cleaned.equals(".git", ignoreCase = true) || !ImportRules.isSafePath(cleaned)) "file" else cleaned
    }

    /** Folder one batch of picked files is copied into: `.pocketagents/attachments/20261113-101502`. A new folder per batch never replaces a file. */
    fun uploadDir(nowMillis: Long, batch: Int): String {
        val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date(nowMillis))
        return "$UPLOAD_DIR/$stamp" + if (batch > 1) "-$batch" else ""
    }

    /** `chat.send.attachments`. */
    fun sendPayload(attachments: List<ComposerAttachment>): JSONArray = JSONArray().apply {
        attachments.forEach { a ->
            put(JSONObject().put("path", a.path).put("source", if (a.source == AttachSource.UPLOAD) "upload" else "project"))
        }
    }

    fun toBlocks(attachments: List<ComposerAttachment>): List<Block.FileChip> = attachments.map {
        Block.FileChip(it.id, it.name, it.sizeBytes, path = it.path, source = if (it.source == AttachSource.UPLOAD) "upload" else "project")
    }

    /** The `file` blocks of a stored user message (`blocksJson`). */
    fun fileBlocks(blocksJson: String): List<Block.FileChip> {
        if (blocksJson.isBlank() || !blocksJson.contains("\"file\"")) return emptyList()
        val arr = runCatching { JSONArray(blocksJson) }.getOrNull() ?: return emptyList()
        val out = ArrayList<Block.FileChip>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (o.optString("type") != "file") continue
            val path = o.optString("path")
            val name = o.optString("name").ifBlank { path.substringAfterLast('/') }
            if (name.isBlank()) continue
            out += Block.FileChip(
                id = o.optString("id").ifBlank { "file-$i-$path" },
                name = name,
                sizeBytes = o.optLong("sizeBytes", 0),
                mimeType = o.optString("mimeType").takeIf { it.isNotBlank() },
                path = path.takeIf { it.isNotBlank() },
                source = o.optString("source").takeIf { it.isNotBlank() },
            )
        }
        return out
    }
}
