package com.pocketagents.ui.projects.transfer

import android.content.Context
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.projects.detail.ProjectDetailViewModel
import com.pocketagents.ui.projects.detail.ShareReady
import com.pocketagents.ui.projects.detail.TransferSink
import com.pocketagents.ui.projects.detail.TransferSinks
import com.pocketagents.ui.readBridgeConfig
import com.pocketagents.ui.runOnMainThread
import org.json.JSONObject
import java.io.InputStream
import java.io.OutputStream
import java.util.Base64
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

enum class TransferKind { IMPORT_FOLDER, ADD_FILES, EXPORT_ZIP }

enum class TransferPhase { PREPARING, COPYING, FINISHING }

/** The one copy that is running. [projectId] is blank until a folder import has made its project. */
data class TransferJob(
    val kind: TransferKind,
    val projectId: String,
    val title: String,
    val phase: TransferPhase = TransferPhase.PREPARING,
    val done: Int = 0,
    val total: Int = 0,
    val bytesDone: Long = 0,
    val bytesTotal: Long = 0,
) {
    val canCancel: Boolean get() = phase != TransferPhase.FINISHING
}

/** What the last import did, shown until the owner dismisses it. */
data class TransferResult(val id: Long, val kind: TransferKind, val projectId: String, val head: String, val text: String)

data class TransferUiState(
    val connected: Boolean = false,
    val job: TransferJob? = null,
    val result: TransferResult? = null,
    val shareReady: ShareReady? = null,
    val notice: String? = null,
    val noticeId: Long = 0,
)

/** A folder the owner picked: its name, the files under it (rules not yet applied) and how many entries the walk left out. */
data class ScannedFolder(val name: String, val files: List<SourceFile>, val excluded: Int)

/** Reads what the owner picked from phone storage; the view model never touches Android storage itself. */
interface ImportSource {
    /** Walks a picked folder. [isExcluded] is asked per path so excluded folders are never entered. */
    fun scanFolder(treeUri: String, isExcluded: (String) -> Boolean, cancelled: () -> Boolean): ScannedFolder
    /** Name and size of each picked document; `rel` is the display name. */
    fun describe(uris: List<String>): List<SourceFile>
    fun open(ref: String): InputStream
}

/**
 * Moves files between phone storage and a project (R1b): a folder becomes a new git project,
 * picked files are added to a project, and a project is written out as a zip. Bytes travel in
 * 512 KB `projects.files.put|get` frames, the same ones `pa project import|export` uses, and the
 * same excludes and limits apply ([ImportRules]). One copy runs at a time.
 */
class ProjectTransferViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
    private val source: ImportSource?,
    private val sinks: TransferSinks?,
    private val work: Executor,
) {
    private var _uiState = TransferUiState()
    val uiState: TransferUiState get() = _uiState
    private val observers = mutableListOf<(TransferUiState) -> Unit>()
    private val io: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private var reconnectPending = false
    private var seq = 0L

    /** Called after a project was created or removed, and after a project's files changed. */
    var onProjectsChanged: (() -> Unit)? = null
    var onFilesChanged: ((projectId: String) -> Unit)? = null

    private class Run(val kind: TransferKind) {
        @Volatile var cancelled = false
        var projectId = ""
        var projectName = ""
        var plan: ImportPlan? = null
        var files: List<SourceFile> = emptyList()
        var index = 0
        var offset = 0L
        var stream: InputStream? = null
        var awaitingPath: String? = null
        var pendingBytes = 0
        var pendingEof = false
        val written = mutableListOf<String>()
        var dirLabel = ""
        // export
        val listing = mutableListOf<SourceFile>()
        var sink: TransferSink? = null
        var zip: ZipOutputStream? = null
        var sharePath: String? = null
        var zipName = ""
    }

    private var run: Run? = null
    /** A half-imported project to remove (`projects.import.abort`) once the runtime is reachable again. */
    private var cleanupProjectId: String? = null

    fun observeState(listener: (TransferUiState) -> Unit) {
        runOnMainThread {
            observers.add(listener)
            listener(_uiState)
        }
    }

    private fun update(fn: (TransferUiState) -> TransferUiState) {
        _uiState = fn(_uiState)
        val snapshot = _uiState
        observers.forEach { it(snapshot) }
    }

    private fun notice(text: String) = update { it.copy(notice = text, noticeId = it.noticeId + 1) }

    fun consumeNotice(id: Long) {
        if (_uiState.noticeId == id) update { it.copy(notice = null) }
    }

    fun dismissResult() = update { it.copy(result = null) }

    fun consumeShare(id: Long) {
        if (_uiState.shareReady?.id == id) update { it.copy(shareReady = null) }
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
                cleanupProjectId?.let { id ->
                    cleanupProjectId = null
                    send("projects.import.abort", JSONObject().put("projectId", id).put("confirm", true))
                }
            }
        }
        client.onMessage = { type, payload, _ -> runOnMainThread { handleFrame(type, payload) } }
        client.onError = { _, _, retryable -> runOnMainThread { if (!retryable) scheduleReconnect(client) } }
        client.onDisconnected = {
            runOnMainThread {
                update { it.copy(connected = false) }
                if (run != null) fail("Lost the connection to your agents.", connected = false)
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

    private fun canStart(): Boolean {
        if (run != null) { notice("Another copy is still running."); return false }
        if (transport?.isConnected() != true) { notice(NOT_CONNECTED); return false }
        return true
    }

    private fun setJob(r: Run, fn: (TransferJob) -> TransferJob) = update { s ->
        if (run !== r || s.job == null) s else s.copy(job = fn(s.job))
    }

    // ---- import a folder as a new project ----

    /** Copy the folder at [treeUri] into a new git project named after it. */
    fun importFolder(treeUri: String, existingNames: Collection<String>) {
        val src = source ?: return
        if (!canStart()) return
        val r = Run(TransferKind.IMPORT_FOLDER)
        run = r
        update { it.copy(job = TransferJob(r.kind, "", "Reading the folder…"), result = null) }
        work.execute {
            val scanned = try { src.scanFolder(treeUri, ImportRules::isExcluded) { r.cancelled } } catch (e: Exception) { null }
            runOnMainThread {
                if (run !== r || r.cancelled) return@runOnMainThread
                if (scanned == null) { fail("The folder could not be read."); return@runOnMainThread }
                val plan = ImportPlan.of(scanned.files, scanned.excluded)
                plan.refusal()?.let { fail(it); return@runOnMainThread }
                r.plan = plan
                r.files = plan.files
                r.projectName = ImportRules.uniqueProjectName(scanned.name, existingNames)
                setJob(r) { it.copy(title = "Importing ${r.projectName}", total = plan.files.size, bytesTotal = plan.bytes) }
                send("projects.create", JSONObject().put("name", r.projectName).put("type", "git_repo"))
            }
        }
    }

    // ---- add files to a project ----

    /** Copy the picked documents into [dir] of [projectId]. A taken name gets ` (2)` rather than replacing a file. */
    fun addFiles(projectId: String, dir: String, uris: List<String>, existingPaths: Collection<String>) {
        val src = source ?: return
        if (uris.isEmpty() || projectId.isBlank() || !canStart()) return
        val r = Run(TransferKind.ADD_FILES)
        r.projectId = projectId
        r.dirLabel = if (dir.isEmpty()) "the project folder" else "$dir/"
        run = r
        update { it.copy(job = TransferJob(r.kind, projectId, "Adding files…"), result = null) }
        work.execute {
            val described = try { src.describe(uris) } catch (e: Exception) { null }
            runOnMainThread {
                if (run !== r || r.cancelled) return@runOnMainThread
                if (described == null) { fail("The files could not be read."); return@runOnMainThread }
                val prefix = if (dir.isEmpty()) "" else "$dir/"
                val taken = existingPaths.filter { it.startsWith(prefix) && !it.removePrefix(prefix).contains('/') }
                    .mapTo(HashSet()) { it.removePrefix(prefix) }
                // Names first, so a picked `.env` or `a/b` is counted as skipped, then a free name each.
                val plan = ImportPlan.of(described.map { it.copy(rel = it.rel.trim()) }.map { if (it.rel.contains('/')) it.copy(rel = "") else it })
                plan.refusal()?.let { fail(it); return@runOnMainThread }
                val placed = plan.files.map { f ->
                    val name = ImportRules.uniqueName(f.rel, taken)
                    taken += name
                    f.copy(rel = prefix + name)
                }
                r.plan = plan
                r.files = placed
                setJob(r) { it.copy(title = "Adding ${TransferFormat.files(placed.size)}", phase = TransferPhase.COPYING, total = placed.size, bytesTotal = plan.bytes) }
                sendChunk(r)
            }
        }
    }

    // ---- upload ----

    /** Read the next chunk of the current file off the main thread and send it. */
    private fun sendChunk(r: Run) {
        val src = source ?: return
        val file = r.files.getOrNull(r.index)
        if (file == null) { uploadsDone(r); return }
        work.execute {
            var failure: String? = null
            var data = ByteArray(0)
            var eof = true
            try {
                val stream = r.stream ?: src.open(file.ref).also { r.stream = it }
                data = readChunk(stream)
                eof = data.size < ImportRules.CHUNK_BYTES
                if (eof) { runCatching { stream.close() }; r.stream = null }
            } catch (e: Exception) {
                runCatching { r.stream?.close() }
                r.stream = null
                failure = "${file.rel.substringAfterLast('/')} could not be read."
            }
            val problem = failure
            runOnMainThread {
                if (run !== r || r.cancelled) return@runOnMainThread
                when {
                    problem != null -> fail(problem)
                    // A file whose size is a whole number of chunks ends with an empty read: nothing to send.
                    data.isEmpty() && r.offset > 0 -> fileDone(r, file)
                    else -> {
                        r.awaitingPath = file.rel
                        if (r.offset == 0L) r.written += file.rel
                        r.pendingBytes = data.size
                        r.pendingEof = eof
                        send("projects.files.put", JSONObject().put("projectId", r.projectId).put("path", file.rel)
                            .put("offset", r.offset).put("data", Base64.getEncoder().encodeToString(data)))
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
        val r = run ?: return
        val path = r.awaitingPath ?: return
        if (payload.optString("projectId") != r.projectId || payload.optString("path") != path) return
        r.awaitingPath = null
        if (!payload.optBoolean("ok", false)) {
            fail("${path.substringAfterLast('/')}: ${failureText(payload)}")
            return
        }
        r.offset += r.pendingBytes
        val sent = r.pendingBytes
        setJob(r) { it.copy(bytesDone = it.bytesDone + sent) }
        val file = r.files[r.index]
        if (r.pendingEof) fileDone(r, file) else sendChunk(r)
    }

    private fun fileDone(r: Run, @Suppress("UNUSED_PARAMETER") file: SourceFile) {
        r.index++
        r.offset = 0
        setJob(r) { it.copy(done = r.index) }
        sendChunk(r)
    }

    private fun uploadsDone(r: Run) {
        when (r.kind) {
            TransferKind.IMPORT_FOLDER -> {
                setJob(r) { it.copy(phase = TransferPhase.FINISHING) }
                send("projects.import.finish", JSONObject().put("projectId", r.projectId).put("message", "Import ${r.projectName} from phone storage"))
            }
            else -> {
                val plan = r.plan
                val skipped = plan?.takeIf { it.skipped > 0 }?.let { " Skipped: ${it.skipSummary()}." }.orEmpty()
                finish(r, TransferResult(++seq, r.kind, r.projectId, "Added ${TransferFormat.files(r.files.size)}",
                    "${TransferFormat.size(plan?.bytes ?: 0)} copied into ${r.dirLabel}.$skipped"))
                onFilesChanged?.invoke(r.projectId)
            }
        }
    }

    // ---- export as zip ----

    /** Zip every file of the project (never `.git`) to share ([saveUri] null) or into the document the owner picked. */
    fun exportZip(projectId: String, projectName: String, saveUri: String?) {
        val target = sinks ?: return
        if (projectId.isBlank() || !canStart()) return
        val r = Run(TransferKind.EXPORT_ZIP)
        r.projectId = projectId
        r.zipName = zipName(projectName)
        try {
            if (saveUri == null) {
                val (sink, path) = target.share(r.zipName)
                r.sink = sink
                r.sharePath = path
            } else {
                r.sink = target.save(saveUri)
            }
        } catch (e: Exception) {
            notice("The zip file could not be created.")
            return
        }
        run = r
        update { it.copy(job = TransferJob(r.kind, projectId, "Zipping ${r.zipName}"), result = null) }
        send("projects.files.list", JSONObject().put("projectId", projectId).put("cursor", 0))
    }

    private fun handleList(payload: JSONObject) {
        val r = run?.takeIf { it.kind == TransferKind.EXPORT_ZIP && it.zip == null && it.index == 0 } ?: return
        if (payload.optString("projectId") != r.projectId) return
        if (!payload.optBoolean("ok", false)) { fail(failureText(payload)); return }
        val arr = payload.optJSONArray("files")
        if (arr != null) for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val path = o.optString("path")
            if (ImportRules.isSafePath(path)) r.listing += SourceFile(path, o.optLong("size", 0), path)
        }
        val next = if (payload.isNull("nextCursor")) -1 else payload.optInt("nextCursor", -1)
        if (next > 0 && r.listing.size <= ImportRules.MAX_FILES) {
            send("projects.files.list", JSONObject().put("projectId", r.projectId).put("cursor", next))
            return
        }
        if (r.listing.isEmpty()) { fail("This project has no files to export."); return }
        r.files = r.listing.toList()
        setJob(r) { it.copy(phase = TransferPhase.COPYING, total = r.files.size, bytesTotal = r.files.sumOf { f -> f.size }) }
        work.execute {
            val opened = try {
                r.zip = ZipOutputStream(SinkStream(r.sink!!))
                true
            } catch (e: Exception) { false }
            runOnMainThread {
                if (run !== r || r.cancelled) return@runOnMainThread
                if (!opened) fail("The zip file could not be written.") else requestChunk(r)
            }
        }
    }

    private fun requestChunk(r: Run) {
        val file = r.files.getOrNull(r.index)
        if (file == null) { zipDone(r); return }
        r.awaitingPath = file.rel
        send("projects.files.get", JSONObject().put("projectId", r.projectId).put("path", file.rel).put("offset", r.offset).put("length", ImportRules.CHUNK_BYTES))
    }

    private fun handleGet(payload: JSONObject) {
        val r = run?.takeIf { it.kind == TransferKind.EXPORT_ZIP } ?: return
        val path = r.awaitingPath ?: return
        if (payload.optString("projectId") != r.projectId || payload.optString("path") != path) return
        // A file deleted since the listing is left out of the zip instead of failing the export.
        val missing = !payload.optBoolean("ok", false) && payload.optString("reason") == "NOT_FOUND" && r.offset == 0L
        if (!payload.optBoolean("ok", false) && !missing) { fail("${path.substringAfterLast('/')}: ${failureText(payload)}"); return }
        if (!missing && payload.optLong("offset", -1) != r.offset) return
        r.awaitingPath = null
        val first = r.offset == 0L
        val eof = missing || payload.optBoolean("eof", false)
        val encoded = if (missing) "" else payload.optString("data")
        work.execute {
            var size = 0
            val ok = try {
                val zip = r.zip!!
                if (!missing) {
                    val data = Base64.getDecoder().decode(encoded)
                    size = data.size
                    if (first) zip.putNextEntry(ZipEntry(path))
                    zip.write(data)
                    if (eof || data.isEmpty()) zip.closeEntry()
                }
                true
            } catch (e: Exception) { false }
            runOnMainThread {
                if (run !== r || r.cancelled) return@runOnMainThread
                if (!ok) { fail("The zip file could not be written."); return@runOnMainThread }
                setJob(r) { it.copy(bytesDone = it.bytesDone + size) }
                if (eof || size == 0) {
                    r.index++
                    r.offset = 0
                    setJob(r) { it.copy(done = r.index) }
                } else {
                    r.offset += size
                }
                requestChunk(r)
            }
        }
    }

    private fun zipDone(r: Run) {
        setJob(r) { it.copy(phase = TransferPhase.FINISHING) }
        work.execute {
            val ok = try {
                r.zip!!.finish()
                r.zip!!.flush()
                r.sink!!.finish()
                true
            } catch (e: Exception) { false }
            runOnMainThread {
                if (run !== r) return@runOnMainThread
                if (!ok) { fail("The zip file could not be written."); return@runOnMainThread }
                run = null
                val share = r.sharePath?.let { ShareReady(++seq, it, r.zipName, "application/zip") }
                update { it.copy(job = null, shareReady = share ?: it.shareReady) }
                if (share == null) notice("Saved ${r.zipName} (${TransferFormat.files(r.files.size)})")
            }
        }
    }

    // ---- ending a run ----

    private fun finish(r: Run, result: TransferResult) {
        if (run !== r) return
        run = null
        update { it.copy(job = null, result = result) }
    }

    /** Stop the running copy and undo what it wrote. */
    fun cancel() {
        val r = run ?: return
        if (_uiState.job?.canCancel == false) return
        r.cancelled = true
        val message = when (r.kind) {
            TransferKind.IMPORT_FOLDER -> if (r.projectId.isBlank()) "Import cancelled. Nothing was copied." else "Import cancelled. Copied files were removed."
            TransferKind.ADD_FILES -> if (r.written.isEmpty()) "Cancelled. Nothing was added." else "Cancelled. The files copied so far were removed."
            TransferKind.EXPORT_ZIP -> "Export cancelled. Nothing was saved."
        }
        end(r, message, connected = true)
    }

    private fun fail(message: String, connected: Boolean = true) {
        val r = run ?: return
        r.cancelled = true
        val undone = when (r.kind) {
            TransferKind.IMPORT_FOLDER -> if (r.projectId.isBlank()) "" else " The half-copied project was removed."
            TransferKind.ADD_FILES -> if (r.written.isEmpty()) "" else " The files copied so far were removed."
            TransferKind.EXPORT_ZIP -> ""
        }
        end(r, message + undone, connected)
    }

    private fun end(r: Run, message: String, connected: Boolean) {
        run = null
        work.execute {
            runCatching { r.stream?.close() }
            runCatching { r.zip?.close() }
            if (r.kind == TransferKind.EXPORT_ZIP) runCatching { r.sink?.abort() }
        }
        when (r.kind) {
            TransferKind.IMPORT_FOLDER -> if (r.projectId.isNotBlank()) {
                if (connected) send("projects.import.abort", JSONObject().put("projectId", r.projectId).put("confirm", true))
                else cleanupProjectId = r.projectId
            }
            TransferKind.ADD_FILES -> if (connected) {
                r.written.forEach { send("projects.files.delete", JSONObject().put("projectId", r.projectId).put("path", it).put("confirm", true)) }
                if (r.written.isNotEmpty()) onFilesChanged?.invoke(r.projectId)
            }
            TransferKind.EXPORT_ZIP -> Unit
        }
        update { it.copy(job = null) }
        notice(message)
    }

    // ---- frames ----

    internal fun handleFrame(type: String, payload: JSONObject) {
        when (type) {
            "projects.created" -> {
                val r = run?.takeIf { it.kind == TransferKind.IMPORT_FOLDER && it.projectId.isBlank() && it.plan != null } ?: return
                val id = payload.optJSONObject("project")?.optString("id").orEmpty()
                if (!payload.optBoolean("ok", false) || id.isBlank()) {
                    val reason = payload.optString("reason")
                    fail(if (reason.startsWith("DUPLICATE_PROJECT_NAME")) "A project named ${r.projectName} already exists." else "The project could not be created.")
                    return
                }
                r.projectId = id
                setJob(r) { it.copy(projectId = id, phase = TransferPhase.COPYING) }
                onProjectsChanged?.invoke()
                sendChunk(r)
            }
            "projects.files.put" -> handlePut(payload)
            "projects.import.finished" -> {
                val r = run?.takeIf { it.kind == TransferKind.IMPORT_FOLDER } ?: return
                if (payload.optString("projectId") != r.projectId) return
                if (!payload.optBoolean("ok", false)) { fail("The files were copied but could not be committed: ${failureText(payload)}"); return }
                val plan = r.plan
                val skipped = plan?.takeIf { it.skipped > 0 }?.let { " Skipped: ${it.skipSummary()}." }.orEmpty()
                finish(r, TransferResult(++seq, r.kind, r.projectId, "Imported ${r.projectName}",
                    "${TransferFormat.files(r.files.size)}, ${TransferFormat.size(plan?.bytes ?: 0)}, saved as one commit. Nothing was pushed anywhere.$skipped"))
                onProjectsChanged?.invoke()
            }
            "projects.files.list" -> handleList(payload)
            "projects.files.get" -> handleGet(payload)
            "projects.import.aborted" -> onProjectsChanged?.invoke()
        }
    }

    private fun failureText(payload: JSONObject): String = when (payload.optString("reason")) {
        "DISK_FULL" -> "There is not enough free space on the phone."
        "FILE_TOO_LARGE" -> "The file is larger than 50 MB."
        "PROJECT_TYPE_RESTRICTED" -> "This project does not hold files."
        "PROJECT_NOT_FOUND" -> "The project no longer exists."
        else -> payload.optString("message").ifBlank { payload.optString("reason").ifBlank { "the runtime refused it" } }
    }

    /** Adapts a [TransferSink] to a stream for the zip writer. */
    private class SinkStream(private val sink: TransferSink) : OutputStream() {
        override fun write(b: Int) = sink.write(byteArrayOf(b.toByte()))
        override fun write(b: ByteArray, off: Int, len: Int) {
            if (len > 0) sink.write(b.copyOfRange(off, off + len))
        }
    }

    companion object {
        private const val NOT_CONNECTED = "Your agents are starting. Try again in a moment."

        fun zipName(projectName: String): String =
            projectName.trim().replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").ifBlank { "project" }.take(80) + ".zip"

        fun create(context: Context): ProjectTransferViewModel {
            val app = context.applicationContext
            return ProjectTransferViewModel(null, app, SafImportSource(app), ProjectDetailViewModel.transferSinks(app), Executors.newSingleThreadExecutor())
        }

        fun createForTest(transport: BridgeTransport, source: ImportSource?, sinks: TransferSinks?): ProjectTransferViewModel =
            ProjectTransferViewModel(transport, null, source, sinks, Executor { it.run() })
    }
}
