package com.pocketagents.ui.attach

import android.content.Context
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.projects.transfer.ImportRules
import com.pocketagents.ui.projects.transfer.ImportSource
import com.pocketagents.ui.projects.transfer.SafImportSource
import com.pocketagents.ui.readBridgeConfig
import com.pocketagents.ui.runOnMainThread
import org.json.JSONObject
import java.io.InputStream
import java.util.Base64
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * The files waiting in the chat composer (R1b).
 *
 * An attachment is always a file in the chat's project folder. A project file is attached
 * by path and nothing is copied. A photo or document picked on the phone (or shared from
 * another app) is first copied into `.pocketagents/attachments/<time>/` of the project (kept out of git) with the same
 * 512 KB `projects.files.put` frames an import uses; removing its chip before sending
 * deletes that copy again. The chat then sends the paths with `chat.send.attachments`.
 */
class AttachmentsViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
    private val source: ImportSource?,
    private val work: Executor,
    private val clock: () -> Long,
) {
    private var _uiState = AttachUiState()
    val uiState: AttachUiState get() = _uiState
    private val observers = mutableListOf<(AttachUiState) -> Unit>()
    private val io: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private var reconnectPending = false
    private var seq = 0L
    private var batch = 0
    private var lastStamp = ""
    private var writable = true

    /** Called after a file was copied into or removed from a project. */
    var onFilesChanged: ((projectId: String) -> Unit)? = null

    private class Pending(val id: String, val ref: String)

    private class Upload(val id: String, val projectId: String, val path: String, val ref: String) {
        @Volatile var cancelled = false
        var stream: InputStream? = null
        var offset = 0L
        var pendingBytes = 0
        var pendingEof = false
        var wrote = false
    }

    private val queue = ArrayDeque<Pending>()
    /** Picked while the runtime was not connected; copied as soon as it is. */
    private val waiting = mutableListOf<String>()
    private var current: Upload? = null
    private val listing = mutableListOf<ProjectFileRef>()
    private var listingProject: String? = null

    fun observeState(listener: (AttachUiState) -> Unit) {
        runOnMainThread {
            observers.add(listener)
            listener(_uiState)
        }
    }

    private fun update(fn: (AttachUiState) -> AttachUiState) {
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
                if (transport === client) {
                    if (_uiState.filesLoading) requestFiles(0)
                    val held = waiting.toList()
                    waiting.clear()
                    if (held.isNotEmpty()) addUploads(held)
                }
            }
        }
        client.onMessage = { type, payload, _ -> runOnMainThread { handleFrame(type, payload) } }
        client.onError = { _, _, retryable -> runOnMainThread { if (!retryable) scheduleReconnect(client) } }
        client.onDisconnected = {
            runOnMainThread {
                failCopies("Lost the connection to your agents.")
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
        val active = transport
        transport = null
        active?.onDisconnected = null
        active?.disconnect()
        io.shutdownNow()
    }

    private fun send(type: String, payload: JSONObject) {
        transport?.send(type, payload)
    }

    private fun connected(): Boolean = transport?.isConnected() == true

    // ---- project ----

    /**
     * The project the open chat belongs to. Changing it empties the composer's list and
     * removes copies made for a message that was never sent. [holdsFiles] is false for a
     * notes project, which has no folder to attach from.
     */
    fun setProject(projectId: String, holdsFiles: Boolean) {
        writable = holdsFiles
        if (projectId == _uiState.projectId) return
        discardAll()
        waiting.clear()
        listing.clear()
        listingProject = null
        update { AttachUiState(projectId = projectId, noticeId = it.noticeId) }
    }

    /** Read the project's file list for the picker and `@name`. */
    fun loadFiles() {
        val projectId = _uiState.projectId
        if (projectId.isBlank() || !writable || _uiState.filesLoading) return
        update { it.copy(filesLoading = true) }
        if (connected()) requestFiles(0)
    }

    private fun requestFiles(cursor: Int) {
        val projectId = _uiState.projectId
        if (cursor == 0) {
            listing.clear()
            listingProject = projectId
        }
        send("projects.files.list", JSONObject().put("projectId", projectId).put("cursor", cursor))
    }

    private fun handleList(payload: JSONObject) {
        val projectId = _uiState.projectId
        if (!_uiState.filesLoading || payload.optString("projectId") != projectId || listingProject != projectId) return
        if (!payload.optBoolean("ok", false)) {
            update { it.copy(filesLoading = false, files = it.files ?: emptyList()) }
            return
        }
        val arr = payload.optJSONArray("files")
        if (arr != null) for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val path = o.optString("path")
            if (ImportRules.isSafePath(path)) listing += ProjectFileRef(path, o.optLong("size", 0))
        }
        val next = if (payload.isNull("nextCursor")) -1 else payload.optInt("nextCursor", -1)
        if (next > 0 && listing.size < MAX_LISTED) {
            requestFiles(next)
            return
        }
        val files = listing.sortedBy { it.path.lowercase() }
        update { it.copy(filesLoading = false, files = files) }
    }

    // ---- attach ----

    private fun hasRoom(): Boolean {
        if (_uiState.attachments.size < AttachFormat.MAX_ATTACHMENTS) return true
        notice(AttachFormat.TOO_MANY)
        return false
    }

    /** Attach a file that is already in the project. Nothing is copied. */
    fun addProjectFile(path: String) {
        if (_uiState.projectId.isBlank() || !ImportRules.isSafePath(path)) return
        if (_uiState.attachments.any { it.path == path }) return
        if (!hasRoom()) return
        val size = _uiState.files?.firstOrNull { it.path == path }?.size ?: 0L
        val name = path.substringAfterLast('/')
        update { it.copy(attachments = it.attachments + ComposerAttachment("att-${++seq}", name, path, size, AttachFormat.kindOf(name), AttachSource.PROJECT)) }
    }

    /** Copy picked photos or documents into the project and attach them. */
    fun addUploads(uris: List<String>) {
        val src = source ?: return
        val projectId = _uiState.projectId
        if (uris.isEmpty()) return
        if (projectId.isBlank() || !writable) { notice(NO_FOLDER); return }
        if (!connected()) {
            // Shared into a sleeping app: the copy starts once the runtime is up.
            waiting += uris
            notice(NOT_CONNECTED)
            return
        }
        if (!hasRoom()) return
        work.execute {
            val described = try { src.describe(uris) } catch (e: Exception) { null }
            runOnMainThread {
                if (_uiState.projectId != projectId) return@runOnMainThread
                if (described == null) { notice("The files could not be read."); return@runOnMainThread }
                val dir = nextUploadDir()
                val taken = HashSet<String>()
                val added = ArrayList<ComposerAttachment>()
                var tooLarge = 0
                var noRoom = false
                for (f in described) {
                    if (_uiState.attachments.size + added.size >= AttachFormat.MAX_ATTACHMENTS) { noRoom = true; break }
                    if (f.size > ImportRules.MAX_FILE_BYTES) { tooLarge++; continue }
                    val name = ImportRules.uniqueName(AttachFormat.safeName(f.rel), taken)
                    taken += name
                    val kind = AttachFormat.kindOf(name)
                    val att = ComposerAttachment("att-${++seq}", name, "$dir/$name", f.size, kind, AttachSource.UPLOAD,
                        status = AttachStatus.COPYING, previewUri = f.ref.takeIf { kind == AttachKind.IMAGE })
                    added += att
                    queue += Pending(att.id, f.ref)
                }
                if (added.isNotEmpty()) update { it.copy(attachments = it.attachments + added) }
                when {
                    noRoom -> notice(AttachFormat.TOO_MANY)
                    tooLarge == 1 -> notice("One file is larger than 50 MB and was left out.")
                    tooLarge > 1 -> notice("$tooLarge files are larger than 50 MB and were left out.")
                }
                pump()
            }
        }
    }

    private fun nextUploadDir(): String {
        val plain = AttachFormat.uploadDir(clock(), 1)
        batch = if (plain == lastStamp) batch + 1 else 1
        lastStamp = plain
        return AttachFormat.uploadDir(clock(), batch)
    }

    /** Take a file off the message. A copy made for it is deleted from the project. */
    fun remove(id: String) {
        val att = _uiState.attachments.firstOrNull { it.id == id } ?: return
        update { it.copy(attachments = it.attachments.filterNot { a -> a.id == id }) }
        if (att.source != AttachSource.UPLOAD) return
        queue.removeAll { it.id == id }
        val up = current?.takeIf { it.id == id }
        if (up != null) {
            up.cancelled = true
            current = null
            closeStream(up)
            if (up.wrote) deleteCopy(up.projectId, up.path)
            pump()
        } else if (att.status == AttachStatus.READY) {
            deleteCopy(_uiState.projectId, att.path)
        }
    }

    /**
     * The message was sent: empty the list and keep the copies, which the message now
     * refers to. Files that failed to copy are dropped with it.
     */
    fun clearSent() {
        if (_uiState.copying) return
        update { it.copy(attachments = emptyList()) }
    }

    private fun discardAll() {
        val projectId = _uiState.projectId
        queue.clear()
        current?.let { up ->
            up.cancelled = true
            closeStream(up)
            if (up.wrote) deleteCopy(up.projectId, up.path)
        }
        current = null
        _uiState.attachments.filter { it.source == AttachSource.UPLOAD && it.status == AttachStatus.READY }
            .forEach { deleteCopy(projectId, it.path) }
    }

    private fun deleteCopy(projectId: String, path: String) {
        if (projectId.isBlank() || !connected()) return
        send("projects.files.delete", JSONObject().put("projectId", projectId).put("path", path).put("confirm", true))
        onFilesChanged?.invoke(projectId)
    }

    private fun closeStream(up: Upload) {
        val stream = up.stream ?: return
        up.stream = null
        work.execute { runCatching { stream.close() } }
    }

    // ---- copy ----

    private fun pump() {
        if (current != null) return
        while (queue.isNotEmpty()) {
            val next = queue.removeFirst()
            val att = _uiState.attachments.firstOrNull { it.id == next.id } ?: continue
            val up = Upload(att.id, _uiState.projectId, att.path, next.ref)
            current = up
            sendChunk(up)
            return
        }
    }

    private fun sendChunk(up: Upload) {
        val src = source ?: return
        work.execute {
            var failed = false
            var data = ByteArray(0)
            var eof = true
            try {
                val stream = up.stream ?: src.open(up.ref).also { up.stream = it }
                data = readChunk(stream)
                eof = data.size < ImportRules.CHUNK_BYTES
                if (eof) { runCatching { stream.close() }; up.stream = null }
            } catch (e: Exception) {
                runCatching { up.stream?.close() }
                up.stream = null
                failed = true
            }
            runOnMainThread {
                if (current !== up || up.cancelled) return@runOnMainThread
                when {
                    failed -> fail(up, "Could not be read")
                    up.offset + data.size > ImportRules.MAX_FILE_BYTES -> fail(up, "Larger than 50 MB")
                    // A file whose size is a whole number of chunks ends with an empty read.
                    data.isEmpty() && up.offset > 0 -> done(up)
                    else -> {
                        up.pendingBytes = data.size
                        up.pendingEof = eof
                        up.wrote = true
                        send("projects.files.put", JSONObject().put("projectId", up.projectId).put("path", up.path)
                            .put("offset", up.offset).put("data", Base64.getEncoder().encodeToString(data)))
                    }
                }
            }
        }
    }

    private fun readChunk(stream: InputStream): ByteArray {
        val buf = ByteArray(ImportRules.CHUNK_BYTES)
        var n = 0
        while (n < buf.size) {
            val got = stream.read(buf, n, buf.size - n)
            if (got < 0) break
            n += got
        }
        return if (n == buf.size) buf else buf.copyOf(n)
    }

    private fun handlePut(payload: JSONObject) {
        val up = current ?: return
        if (payload.optString("projectId") != up.projectId || payload.optString("path") != up.path) return
        if (!payload.optBoolean("ok", false)) {
            fail(up, failureText(payload))
            return
        }
        up.offset += up.pendingBytes
        if (up.pendingEof) done(up) else sendChunk(up)
    }

    private fun done(up: Upload) {
        current = null
        val size = up.offset
        update { s -> s.copy(attachments = s.attachments.map { if (it.id == up.id) it.copy(status = AttachStatus.READY, sizeBytes = size) else it }) }
        onFilesChanged?.invoke(up.projectId)
        pump()
    }

    private fun fail(up: Upload, reason: String) {
        current = null
        up.cancelled = true
        closeStream(up)
        if (up.wrote) deleteCopy(up.projectId, up.path)
        update { s -> s.copy(attachments = s.attachments.map { if (it.id == up.id) it.copy(status = AttachStatus.FAILED, error = reason) else it }) }
        pump()
    }

    /** The connection dropped: nothing still copying can finish. */
    private fun failCopies(reason: String) {
        update { it.copy(filesLoading = false) }
        if (!_uiState.copying) return
        current?.let { up ->
            up.cancelled = true
            closeStream(up)
        }
        current = null
        queue.clear()
        update { s -> s.copy(attachments = s.attachments.map { if (it.status == AttachStatus.COPYING) it.copy(status = AttachStatus.FAILED, error = "Not copied") else it }) }
        notice(reason)
    }

    internal fun handleFrame(type: String, payload: JSONObject) {
        when (type) {
            "projects.files.list" -> handleList(payload)
            "projects.files.put" -> handlePut(payload)
        }
    }

    private fun failureText(payload: JSONObject): String = when (payload.optString("reason")) {
        "DISK_FULL" -> "Not enough free space"
        "FILE_TOO_LARGE" -> "Larger than 50 MB"
        "PROJECT_TYPE_RESTRICTED" -> "This project holds no files"
        "PROJECT_NOT_FOUND" -> "The project no longer exists"
        else -> "Could not be copied"
    }

    companion object {
        internal const val MAX_LISTED = 5_000
        const val NOT_CONNECTED = "Your agents are starting. The files are attached once they are up."
        const val NO_FOLDER = "This project has no folder, so files can't be attached here. Open a chat in a project with files."

        fun create(context: Context): AttachmentsViewModel {
            val app = context.applicationContext
            return AttachmentsViewModel(null, app, SafImportSource(app), Executors.newSingleThreadExecutor(), System::currentTimeMillis)
        }

        fun createForTest(transport: BridgeTransport, source: ImportSource?, clock: () -> Long = { 0L }): AttachmentsViewModel =
            AttachmentsViewModel(transport, null, source, Executor { it.run() }, clock)
    }
}
