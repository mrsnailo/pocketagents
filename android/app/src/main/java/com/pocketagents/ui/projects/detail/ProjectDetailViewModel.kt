package com.pocketagents.ui.projects.detail

import android.content.Context
import android.net.Uri
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.readBridgeConfig
import com.pocketagents.ui.runOnMainThread
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.OutputStream
import java.util.Base64
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

enum class ProjectTab { FILES, CHATS, BRANCHES }

/** The read-only file viewer; null fields are still loading. */
data class FileViewerState(
    val file: ProjectFile,
    val kind: FileKind,
    val loading: Boolean = true,
    val text: String? = null,
    /** True when [text] is only the first part of the file. */
    val truncated: Boolean = false,
    val image: ByteArray? = null,
    val error: String? = null,
    val markdownRendered: Boolean = true,
) {
    // Identity equality for the image bytes keeps state comparison cheap.
    override fun equals(other: Any?): Boolean = this === other ||
        (other is FileViewerState && file == other.file && kind == other.kind && loading == other.loading && text == other.text &&
            truncated == other.truncated && image === other.image && error == other.error && markdownRendered == other.markdownRendered)
    override fun hashCode(): Int = file.hashCode() * 31 + kind.hashCode()
}

enum class TransferPurpose { SHARE, SAVE }

/** A whole-file copy out of the project (share sheet or "Save to phone"). */
data class FileTransferState(val path: String, val purpose: TransferPurpose, val received: Long, val size: Long)

/** A finished share copy, waiting for the screen to open the share sheet. */
data class ShareReady(val id: Long, val localPath: String, val name: String, val mime: String)

enum class ChatStep { MENU, RENAME, DELETE }

/** The rename / archive / delete flow for one chat. */
data class ChatActionsState(
    val projectId: String,
    val chat: ProjectChat,
    val step: ChatStep = ChatStep.MENU,
    val preview: DeletePreview? = null,
    val working: Boolean = false,
    val error: String? = null,
)

/** "Delete chats older than…": the chosen age and what it would remove. */
data class OlderDeleteState(
    val projectId: String,
    val days: Int,
    val preview: DeletePreview? = null,
    val loading: Boolean = true,
    val working: Boolean = false,
    val error: String? = null,
)

data class ProjectDetailUiState(
    val projectId: String = "",
    val tab: ProjectTab = ProjectTab.FILES,
    val connected: Boolean = false,
    /** null until the first complete listing. */
    val files: List<ProjectFile>? = null,
    val filesLoading: Boolean = false,
    val filesError: String? = null,
    val filesTruncated: Boolean = false,
    val projectType: String = "",
    val contextPath: String? = null,
    val query: String = "",
    val dir: String = "",
    val viewer: FileViewerState? = null,
    val transfer: FileTransferState? = null,
    val shareReady: ShareReady? = null,
    val deletingFile: String? = null,
    /** null until loaded. */
    val chats: List<ProjectChat>? = null,
    val archivedChats: List<ProjectChat>? = null,
    val showArchived: Boolean = false,
    val chatActions: ChatActionsState? = null,
    val olderDelete: OlderDeleteState? = null,
    val notice: String? = null,
    val noticeId: Long = 0,
)

/** Where a whole-file copy is written; the view model never touches Android storage itself. */
interface TransferSink {
    fun write(bytes: ByteArray)
    fun finish()
    fun abort()
}

/** Builds the sinks for share (a cache file; returns its path) and save (a document the owner picked). */
interface TransferSinks {
    fun share(name: String): Pair<TransferSink, String>
    fun save(uri: String): TransferSink
}

/**
 * Bridge-backed model for one project's detail screen (R1b): the file browser and viewer,
 * and the project's chats with rename, archive and delete. The runtime owns every file and
 * chat; this mirrors frames and moves file bytes in 512 KB chunks.
 */
class ProjectDetailViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
    private val sinks: TransferSinks?,
    private val work: Executor,
    private val now: () -> Long,
) {
    private var _uiState = ProjectDetailUiState()
    val uiState: ProjectDetailUiState get() = _uiState
    private val observers = mutableListOf<(ProjectDetailUiState) -> Unit>()
    private val io: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private var reconnectPending = false
    private var listing = mutableListOf<ProjectFile>()
    private var shareSeq = 0L

    /** One sequential read of a project file; replies are matched by path and offset. */
    private class Download(
        val projectId: String,
        val path: String,
        val limit: Long,
        val onChunk: (data: ByteArray) -> Unit,
        val onDone: (received: Long, size: Long) -> Unit,
        val onError: (String) -> Unit,
    ) {
        var offset = 0L
        var cancelled = false
    }

    private var active: Download? = null
    private val queue = ArrayDeque<Download>()

    fun observeState(listener: (ProjectDetailUiState) -> Unit) {
        runOnMainThread {
            observers.add(listener)
            listener(_uiState)
        }
    }

    private fun update(fn: (ProjectDetailUiState) -> ProjectDetailUiState) {
        _uiState = fn(_uiState)
        val snapshot = _uiState
        observers.forEach { it(snapshot) }
    }

    private fun notice(text: String) = update { it.copy(notice = text, noticeId = it.noticeId + 1) }

    fun consumeNotice(id: Long) {
        if (_uiState.noticeId == id) update { it.copy(notice = null) }
    }

    // ---- connection ----

    fun connect() {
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
                if (_uiState.projectId.isNotBlank()) reload()
            }
        }
        client.onMessage = { type, payload, _ -> runOnMainThread { handleFrame(type, payload) } }
        client.onError = { _, _, retryable -> runOnMainThread { if (!retryable) scheduleReconnect(client) } }
        client.onDisconnected = {
            runOnMainThread {
                update { it.copy(connected = false, filesLoading = false) }
                failDownloads("Lost the connection to your agents.")
                scheduleReconnect(client)
            }
        }
    }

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
        }, 2, TimeUnit.SECONDS)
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

    // ---- project ----

    /** Show [projectId]; a different project starts from an empty state. */
    fun open(projectId: String) {
        if (projectId.isBlank()) return
        if (_uiState.projectId != projectId) {
            cancelDownloads()
            update {
                ProjectDetailUiState(projectId = projectId, connected = it.connected, noticeId = it.noticeId,
                    chatActions = it.chatActions, olderDelete = null)
            }
        }
        reload()
    }

    fun reload() {
        loadFiles()
        loadChats()
    }

    fun selectTab(tab: ProjectTab) = update { it.copy(tab = tab) }

    // ---- files ----

    fun loadFiles() {
        val projectId = _uiState.projectId
        if (projectId.isBlank()) return
        listing = mutableListOf()
        update { it.copy(filesLoading = true, filesError = null) }
        send("projects.files.list", JSONObject().put("projectId", projectId).put("cursor", 0))
    }

    fun setQuery(query: String) = update { it.copy(query = query) }

    fun openDir(dir: String) = update { it.copy(dir = dir, query = "") }

    /** One level up in the browser; false when already at the project root with no search. */
    fun navigateUp(): Boolean {
        val s = _uiState
        return when {
            s.viewer != null -> { closeFile(); true }
            s.tab == ProjectTab.FILES && s.query.isNotEmpty() -> { setQuery(""); true }
            s.tab == ProjectTab.FILES && s.dir.isNotEmpty() -> { update { it.copy(dir = ProjectFilesLogic.parentDir(it.dir)) }; true }
            else -> false
        }
    }

    fun openFile(file: ProjectFile) {
        val projectId = _uiState.projectId
        val named = ProjectFilesLogic.kindByName(file.path)
        val kind = when {
            named == FileKind.IMAGE && file.size > MAX_IMAGE_BYTES -> FileKind.BINARY
            else -> named
        }
        if (kind == FileKind.BINARY) {
            update { it.copy(viewer = FileViewerState(file, FileKind.BINARY, loading = false)) }
            return
        }
        // An unknown extension is shown as text unless its first bytes say otherwise.
        update { it.copy(viewer = FileViewerState(file, kind ?: FileKind.TEXT)) }
        val limit = if (kind == FileKind.IMAGE) MAX_IMAGE_BYTES else MAX_TEXT_BYTES
        val buffer = ByteArrayOutputStream()
        enqueue(Download(
            projectId = projectId,
            path = file.path,
            limit = limit,
            onChunk = { buffer.write(it) },
            onDone = { received, size ->
                val bytes = buffer.toByteArray()
                updateViewer(file) { v ->
                    when {
                        v.kind == FileKind.IMAGE -> v.copy(loading = false, image = bytes)
                        kind == null && ProjectFilesLogic.looksBinary(bytes) -> v.copy(loading = false, kind = FileKind.BINARY)
                        else -> v.copy(loading = false, text = String(bytes, Charsets.UTF_8), truncated = received < size)
                    }
                }
            },
            onError = { message -> updateViewer(file) { it.copy(loading = false, error = message) } },
        ))
    }

    private fun updateViewer(file: ProjectFile, fn: (FileViewerState) -> FileViewerState) = update { s ->
        val v = s.viewer
        if (v == null || v.file.path != file.path || s.projectId.isBlank()) s else s.copy(viewer = fn(v))
    }

    fun closeFile() {
        val open = _uiState.viewer ?: return
        cancelDownload { it.path == open.file.path && _uiState.transfer?.path != it.path }
        update { it.copy(viewer = null) }
    }

    fun setMarkdownRendered(rendered: Boolean) = update { s -> s.copy(viewer = s.viewer?.copy(markdownRendered = rendered)) }

    /** Copy the whole file to the cache, then hand it to the share sheet ([ShareReady]). */
    fun shareFile(file: ProjectFile) {
        val target = sinks ?: return
        if (_uiState.transfer != null) { notice("Another file is still being copied."); return }
        val (sink, localPath) = try { target.share(file.name) } catch (e: Exception) { notice("The file could not be prepared for sharing."); return }
        startTransfer(file, TransferPurpose.SHARE, sink) {
            val id = ++shareSeq
            update { it.copy(shareReady = ShareReady(id, localPath, file.name, ProjectFilesLogic.mimeType(file.path))) }
        }
    }

    fun consumeShare(id: Long) {
        if (_uiState.shareReady?.id == id) update { it.copy(shareReady = null) }
    }

    /** Copy the whole file into the document the owner picked ([uri]). */
    fun saveFile(file: ProjectFile, uri: String) {
        val target = sinks ?: return
        if (_uiState.transfer != null) { notice("Another file is still being copied."); return }
        val sink = try { target.save(uri) } catch (e: Exception) { notice("The file could not be saved there."); return }
        startTransfer(file, TransferPurpose.SAVE, sink) { notice("Saved ${file.name}") }
    }

    private fun startTransfer(file: ProjectFile, purpose: TransferPurpose, sink: TransferSink, onDone: () -> Unit) {
        update { it.copy(transfer = FileTransferState(file.path, purpose, 0, file.size)) }
        var received = 0L
        enqueue(Download(
            projectId = _uiState.projectId,
            path = file.path,
            limit = Long.MAX_VALUE,
            onChunk = { data ->
                sink.write(data)
                received += data.size
                val soFar = received
                runOnMainThread { update { s -> if (s.transfer?.path == file.path) s.copy(transfer = s.transfer.copy(received = soFar)) else s } }
            },
            onDone = { _, _ ->
                work.execute {
                    val ok = try { sink.finish(); true } catch (e: Exception) { false }
                    runOnMainThread {
                        update { it.copy(transfer = null) }
                        if (ok) onDone() else notice("${file.name} could not be written.")
                    }
                }
            },
            onError = { message ->
                work.execute { runCatching { sink.abort() } }
                update { it.copy(transfer = null) }
                notice(message)
            },
        ))
    }

    fun cancelTransfer() {
        val t = _uiState.transfer ?: return
        cancelDownload { it.path == t.path && it.limit == Long.MAX_VALUE }
        update { it.copy(transfer = null) }
    }

    fun deleteFile(file: ProjectFile) {
        val projectId = _uiState.projectId
        if (projectId.isBlank() || _uiState.deletingFile != null) return
        update { it.copy(deletingFile = file.path) }
        send("projects.files.delete", JSONObject().put("projectId", projectId).put("path", file.path).put("confirm", true))
    }

    // ---- downloads ----

    private fun enqueue(download: Download) {
        queue.addLast(download)
        pump()
    }

    private fun pump() {
        if (active != null) return
        val next = queue.removeFirstOrNull() ?: return
        if (transport?.isConnected() != true) {
            next.cancelled = true
            next.onError(NOT_CONNECTED)
            pump()
            return
        }
        active = next
        request(next)
    }

    private fun request(d: Download) {
        val length = minOf(CHUNK_BYTES.toLong(), d.limit - d.offset).toInt()
        send("projects.files.get", JSONObject().put("projectId", d.projectId).put("path", d.path).put("offset", d.offset).put("length", length))
    }

    private fun cancelDownload(match: (Download) -> Boolean) {
        queue.removeAll { if (match(it)) { it.cancelled = true; true } else false }
        active?.takeIf(match)?.let { it.cancelled = true; it.onError(CANCELLED); active = null; pump() }
    }

    private fun cancelDownloads() {
        queue.forEach { it.cancelled = true }
        queue.clear()
        active?.let { it.cancelled = true; it.onError(CANCELLED) }
        active = null
        update { it.copy(transfer = null) }
    }

    private fun failDownloads(message: String) {
        val all = listOfNotNull(active) + queue
        active = null
        queue.clear()
        all.forEach { it.cancelled = true; it.onError(message) }
    }

    private fun handleFileChunk(payload: JSONObject) {
        val d = active ?: return
        if (payload.optString("projectId") != d.projectId || payload.optString("path") != d.path) return
        if (!payload.optBoolean("ok", false)) {
            active = null
            d.onError(ProjectDetailFormat.failure(payload.optString("reason"), payload.optString("message")))
            pump()
            return
        }
        if (payload.optLong("offset", -1) != d.offset) return
        val size = payload.optLong("size", 0)
        val eof = payload.optBoolean("eof", false)
        val encoded = payload.optString("data")
        work.execute {
            val failure: String? = try {
                val data = Base64.getDecoder().decode(encoded)
                if (!d.cancelled) d.onChunk(data)
                d.offset += data.size
                if (data.isEmpty() && !eof) "The file could not be read." else null
            } catch (e: Exception) {
                "The file could not be copied."
            }
            runOnMainThread {
                if (d.cancelled || active !== d) return@runOnMainThread
                when {
                    failure != null -> { active = null; d.onError(failure); pump() }
                    eof || d.offset >= d.limit -> { active = null; d.onDone(d.offset, size); pump() }
                    else -> request(d)
                }
            }
        }
    }

    // ---- chats ----

    fun loadChats() {
        val projectId = _uiState.projectId
        if (projectId.isBlank()) return
        send("sessions.list", JSONObject().put("projectId", projectId).put("limit", CHAT_LIST_LIMIT))
        send("sessions.list", JSONObject().put("projectId", projectId).put("limit", CHAT_LIST_LIMIT).put("archived", true))
    }

    fun setShowArchived(show: Boolean) = update { it.copy(showArchived = show) }

    /** Open the rename / archive / delete menu for a chat (also used from the chat screen). */
    fun openChatActions(projectId: String, chat: ProjectChat) {
        if (projectId.isBlank() || chat.id.isBlank()) return
        update { it.copy(chatActions = ChatActionsState(projectId, chat)) }
    }

    fun closeChatActions() = update { it.copy(chatActions = null) }

    fun startRename() = update { s -> s.copy(chatActions = s.chatActions?.copy(step = ChatStep.RENAME, error = null)) }

    fun renameChat(title: String) {
        val a = _uiState.chatActions ?: return
        val clean = title.replace(Regex("\\s+"), " ").trim()
        if (clean.isEmpty()) { update { it.copy(chatActions = a.copy(error = "Enter a name for the chat.")) }; return }
        update { it.copy(chatActions = a.copy(working = true, error = null)) }
        send("sessions.rename", JSONObject().put("projectId", a.projectId).put("sessionId", a.chat.id).put("title", clean.take(MAX_TITLE_CHARS)))
    }

    fun toggleArchive() {
        val a = _uiState.chatActions ?: return
        update { it.copy(chatActions = a.copy(working = true, error = null)) }
        send("sessions.archive", JSONObject().put("projectId", a.projectId).put("sessionId", a.chat.id).put("archived", !a.chat.archived))
    }

    /** Ask the runtime what deleting the chat would remove; the dialog shows it before confirming. */
    fun startDelete() {
        val a = _uiState.chatActions ?: return
        update { it.copy(chatActions = a.copy(step = ChatStep.DELETE, preview = null, error = null)) }
        send("sessions.deletePreview", JSONObject().put("projectId", a.projectId).put("sessionIds", JSONArray().put(a.chat.id)))
    }

    fun confirmDelete() {
        val a = _uiState.chatActions ?: return
        val preview = a.preview ?: return
        if (preview.deletable.isEmpty() || a.working) return
        update { it.copy(chatActions = a.copy(working = true, error = null)) }
        send("sessions.delete", JSONObject().put("projectId", a.projectId).put("sessionIds", JSONArray().put(a.chat.id)).put("confirm", true))
    }

    fun openOlderDelete(days: Int = 30) {
        val projectId = _uiState.projectId
        if (projectId.isBlank()) return
        update { it.copy(olderDelete = OlderDeleteState(projectId, days)) }
        send("sessions.deletePreview", JSONObject().put("projectId", projectId).put("olderThan", now() - days * DAY_MS))
    }

    fun closeOlderDelete() = update { it.copy(olderDelete = null) }

    fun confirmOlderDelete() {
        val o = _uiState.olderDelete ?: return
        val ids = o.preview?.deletable?.map { it.sessionId }.orEmpty()
        if (ids.isEmpty() || o.working) return
        update { it.copy(olderDelete = o.copy(working = true, error = null)) }
        send("sessions.delete", JSONObject().put("projectId", o.projectId).put("sessionIds", JSONArray(ids)).put("confirm", true))
    }

    // ---- frames ----

    internal fun handleFrame(type: String, payload: JSONObject) {
        when (type) {
            "projects.files.list" -> handleFilesListed(payload)
            "projects.files.get" -> handleFileChunk(payload)
            "projects.files.delete" -> handleFileDeleted(payload)
            "sessions.listed" -> handleChatsListed(payload)
            "sessions.rename" -> handleRenamed(payload)
            "sessions.archive" -> handleArchived(payload)
            "sessions.deletePreview" -> handleDeletePreview(payload)
            "sessions.delete" -> handleDeleted(payload)
            "sessions.changed" -> if (payload.optString("projectId") == _uiState.projectId) loadChats()
        }
    }

    private fun handleFilesListed(payload: JSONObject) {
        val projectId = _uiState.projectId
        if (payload.optString("projectId") != projectId || !_uiState.filesLoading) return
        if (!payload.optBoolean("ok", false)) {
            update { it.copy(filesLoading = false, files = it.files ?: emptyList(),
                filesError = ProjectDetailFormat.failure(payload.optString("reason"), payload.optString("message"))) }
            return
        }
        val arr = payload.optJSONArray("files")
        for (i in 0 until (arr?.length() ?: 0)) arr?.optJSONObject(i)?.let(ProjectDetailParsing::file)?.let { listing.add(it) }
        if (!payload.isNull("nextCursor")) {
            send("projects.files.list", JSONObject().put("projectId", projectId).put("cursor", payload.optInt("nextCursor")))
            return
        }
        val files = listing.toList()
        update { s ->
            // A folder that no longer exists falls back to the nearest one that does.
            var dir = s.dir
            while (dir.isNotEmpty() && files.none { it.path.startsWith("$dir/") }) dir = ProjectFilesLogic.parentDir(dir)
            s.copy(files = files, filesLoading = false, filesError = null, filesTruncated = payload.optBoolean("truncated", false),
                projectType = payload.optString("type"), contextPath = payload.optString("contextPath").takeIf { it.isNotBlank() && !payload.isNull("contextPath") }, dir = dir)
        }
    }

    private fun handleFileDeleted(payload: JSONObject) {
        val path = _uiState.deletingFile ?: return
        if (payload.optString("projectId") != _uiState.projectId) return
        update { it.copy(deletingFile = null) }
        if (!payload.optBoolean("ok", false)) {
            notice(ProjectDetailFormat.failure(payload.optString("reason"), payload.optString("message")))
            return
        }
        update { s ->
            val files = s.files?.filterNot { it.path == path }
            var dir = s.dir
            while (dir.isNotEmpty() && files?.none { it.path.startsWith("$dir/") } != false) dir = ProjectFilesLogic.parentDir(dir)
            s.copy(files = files, dir = dir, viewer = s.viewer?.takeIf { it.file.path != path })
        }
        notice("Deleted ${path.substringAfterLast('/')}")
    }

    private fun handleChatsListed(payload: JSONObject) {
        if (!payload.optBoolean("ok", false) || payload.optString("projectId") != _uiState.projectId) return
        val archived = payload.optBoolean("archived", false)
        val arr = payload.optJSONArray("sessions")
        val chats = (0 until (arr?.length() ?: 0)).mapNotNull { i -> arr?.optJSONObject(i)?.let { ProjectDetailParsing.chat(it, archived) } }
        update { if (archived) it.copy(archivedChats = chats) else it.copy(chats = chats) }
    }

    private fun actionFor(payload: JSONObject): ChatActionsState? =
        _uiState.chatActions?.takeIf { payload.optString("sessionId").let { id -> id.isBlank() || id == it.chat.id } }

    private fun handleRenamed(payload: JSONObject) {
        val a = actionFor(payload) ?: return
        if (!payload.optBoolean("ok", false)) {
            update { it.copy(chatActions = a.copy(working = false, error = ProjectDetailFormat.failure(payload.optString("reason"), payload.optString("message")))) }
            return
        }
        update { it.copy(chatActions = null) }
        notice("Renamed to ${payload.optString("title")}")
    }

    private fun handleArchived(payload: JSONObject) {
        val a = actionFor(payload) ?: return
        update { it.copy(chatActions = null) }
        if (!payload.optBoolean("ok", false)) {
            notice(ProjectDetailFormat.failure(payload.optString("reason"), payload.optString("message")))
            return
        }
        notice(if (payload.optBoolean("archived", true)) "Archived ${a.chat.displayTitle()}" else "Unarchived ${a.chat.displayTitle()}")
    }

    private fun handleDeletePreview(payload: JSONObject) {
        val ok = payload.optBoolean("ok", false)
        val failure = if (ok) null else ProjectDetailFormat.failure(payload.optString("reason"), payload.optString("message"))
        if (payload.has("olderThan") || (_uiState.chatActions?.step != ChatStep.DELETE && _uiState.olderDelete != null)) {
            val o = _uiState.olderDelete ?: return
            update { it.copy(olderDelete = o.copy(loading = false, preview = if (ok) ProjectDetailParsing.deletePreview(payload) else null, error = failure)) }
            return
        }
        val a = _uiState.chatActions?.takeIf { it.step == ChatStep.DELETE } ?: return
        if (!ok) { update { it.copy(chatActions = a.copy(error = failure)) }; return }
        val preview = ProjectDetailParsing.deletePreview(payload)
        if (preview.chats.none { it.sessionId == a.chat.id }) {
            update { it.copy(chatActions = a.copy(error = "This chat no longer exists.")) }
            return
        }
        update { it.copy(chatActions = a.copy(preview = preview)) }
    }

    private fun handleDeleted(payload: JSONObject) {
        val deleted = payload.optJSONArray("deleted")?.length() ?: 0
        val failedArr = payload.optJSONArray("failed")
        val failed = failedArr?.length() ?: 0
        val firstFailure = failedArr?.optJSONObject(0)?.optString("reason").orEmpty()
        val topFailure = payload.optString("reason")
        val o = _uiState.olderDelete?.takeIf { it.working }
        val a = _uiState.chatActions?.takeIf { it.working && it.step == ChatStep.DELETE }
        when {
            o != null -> {
                update { it.copy(olderDelete = null) }
                notice(when {
                    deleted == 0 -> ProjectDetailFormat.failure(firstFailure.ifBlank { topFailure }, payload.optString("message"))
                    failed > 0 -> "Deleted ${ProjectDetailFormat.plural(deleted, "chat")}. ${ProjectDetailFormat.plural(failed, "chat")} could not be deleted."
                    else -> "Deleted ${ProjectDetailFormat.plural(deleted, "chat")}"
                })
            }
            a != null -> {
                if (deleted == 0) {
                    update { it.copy(chatActions = a.copy(working = false, error = ProjectDetailFormat.failure(firstFailure.ifBlank { topFailure }, payload.optString("message")))) }
                } else {
                    update { it.copy(chatActions = null) }
                    notice("Deleted ${a.chat.displayTitle()}")
                }
            }
        }
    }

    companion object {
        const val CHUNK_BYTES = 512 * 1024
        /** The viewer shows at most the first megabyte of a text file. */
        const val MAX_TEXT_BYTES = 1024L * 1024
        /** Larger images are offered for share/save instead of being decoded. */
        const val MAX_IMAGE_BYTES = 12L * 1024 * 1024
        const val CHAT_LIST_LIMIT = 100
        const val MAX_TITLE_CHARS = 120
        const val DAY_MS = 24L * 60 * 60 * 1000
        private const val CANCELLED = "Cancelled"
        private const val NOT_CONNECTED = "Your agents are starting. Try again in a moment."

        /** Share and save sinks for other copies out of a project (the zip export). */
        fun transferSinks(context: Context): TransferSinks = AndroidTransferSinks(context.applicationContext)

        fun create(context: Context): ProjectDetailViewModel {
            val app = context.applicationContext
            val worker = Executors.newSingleThreadExecutor()
            return ProjectDetailViewModel(null, app, AndroidTransferSinks(app), worker, System::currentTimeMillis)
        }

        fun createForTest(
            transport: BridgeTransport,
            sinks: TransferSinks? = null,
            now: () -> Long = System::currentTimeMillis,
        ): ProjectDetailViewModel = ProjectDetailViewModel(transport, null, sinks, Executor { it.run() }, now)
    }
}

/** Sinks backed by the app cache (share) and the Storage Access Framework (save). */
internal class AndroidTransferSinks(private val context: Context) : TransferSinks {
    private class StreamSink(private val open: () -> OutputStream, private val onAbort: () -> Unit) : TransferSink {
        private var out: OutputStream? = null
        override fun write(bytes: ByteArray) {
            val stream = out ?: open().also { out = it }
            stream.write(bytes)
        }
        override fun finish() {
            // An empty file still has to be created.
            (out ?: open()).close()
            out = null
        }
        override fun abort() {
            runCatching { out?.close() }
            out = null
            onAbort()
        }
    }

    override fun share(name: String): Pair<TransferSink, String> {
        val root = File(context.cacheDir, SHARE_DIR)
        // Earlier shares are no longer needed once a new one starts.
        root.listFiles()?.forEach { it.deleteRecursively() }
        val dir = File(root, UUID.randomUUID().toString()).apply { mkdirs() }
        val file = File(dir, name.replace('/', '_').ifBlank { "file" })
        return StreamSink({ file.outputStream() }, { dir.deleteRecursively() }) to file.absolutePath
    }

    override fun save(uri: String): TransferSink {
        val target = Uri.parse(uri)
        return StreamSink(
            { context.contentResolver.openOutputStream(target, "wt") ?: throw java.io.IOException("cannot open $uri") },
            { runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, target) } },
        )
    }

    companion object {
        const val SHARE_DIR = "shared"
    }
}
