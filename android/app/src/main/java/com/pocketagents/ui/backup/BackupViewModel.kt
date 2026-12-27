package com.pocketagents.ui.backup

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.security.AndroidProviderCredentialStore
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.readBridgeConfig
import com.pocketagents.ui.runOnMainThread
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/**
 * Settings › Backup & restore. Owns its own bridge session (like Accounts). The runtime
 * builds and checks the backup; this class only copies the file between the owner's
 * chosen location (Storage Access Framework, no storage permission) and the runtime's
 * staging folder `cacheDir/pocketagents-backup`, and stores what comes back:
 * provider keys into the Android Keystore and app preferences into SharedPreferences.
 *
 * Passphrases and key values are never logged or kept in state.
 */
class BackupViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
    private val io: Executor,
    private val keyStore: ((String, String) -> Unit)?,
) {
    private val _state = MutableStateFlow(BackupUiState())
    val state: StateFlow<BackupUiState> = _state.asStateFlow()
    private var generation = 0L
    private var connected = false
    private var exportTarget: Uri? = null

    private fun update(fn: (BackupUiState) -> BackupUiState) { _state.value = fn(_state.value) }

    private val stagingDir: File? get() = context?.let { File(it.cacheDir, STAGING_DIR) }

    fun connect() {
        val gen = ++generation
        update { it.copy(connection = "connecting") }
        val existing = transport
        if (existing != null && context == null) { wire(existing, gen); existing.connect(); return }
        transport?.disconnect()
        transport = null
        io.execute {
            val (port, token) = readBridgeConfig(context)
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                val client = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                transport = client
                wire(client, gen)
                client.connect()
            }
        }
    }

    private fun wire(client: BridgeTransport, gen: Long) {
        client.onReady = {
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                connected = true
                update { it.copy(connection = "connected") }
                refresh()
            }
        }
        client.onMessage = { type, payload, _ ->
            if (type.startsWith("workspace.")) runOnMainThread { if (gen == generation) handleFrame(type, payload) }
        }
        client.onError = { _, message, retryable ->
            runOnMainThread {
                if (gen == generation && !retryable) { connected = false; update { it.copy(connection = "disconnected", message = message.ifBlank { null }) } }
            }
        }
        client.onDisconnected = {
            runOnMainThread {
                if (gen != generation) return@runOnMainThread
                connected = false
                update {
                    it.copy(
                        connection = "disconnected",
                        export = if (it.export is ExportPhase.Running) ExportPhase.Failed("Your agents stopped. Nothing was saved.") else it.export,
                        import = if (it.import is ImportPhase.Running || it.import is ImportPhase.Checking) ImportPhase.Failed("Your agents stopped. Check the workspace, then try again.") else it.import,
                        undoing = false,
                    )
                }
            }
        }
    }

    fun refresh() {
        val client = transport ?: return
        client.send("workspace.backup.estimate", JSONObject())
        client.send("workspace.backup.status", JSONObject())
    }

    /** Visible for tests: apply one runtime frame. */
    fun handleFrame(type: String, payload: JSONObject) {
        // Plaintext keys and preferences are taken out before the frame reaches state.
        if (type == "workspace.import.applied" && payload.optBoolean("ok")) {
            val keys = payload.optJSONObject("providerKeys")
            val prefs = payload.optJSONObject("appPrefs")
            payload.remove("providerKeys")
            payload.remove("appPrefs")
            persistImported(keys, prefs)
        }
        if (type == "workspace.backup.undone" && payload.optBoolean("ok")) {
            payload.optJSONObject("appPrefs")?.let { persistImported(null, it) }
        }
        update { BackupReducer.reduce(it, type, payload) }
        val s = _state.value
        if (type == "workspace.exported" && s.export is ExportPhase.Copying) copyExport(s.export)
        if (type == "workspace.import.applied" || type == "workspace.backup.undone") refresh()
    }

    // ------------------------------------------------------------ export

    fun setSection(id: String, on: Boolean) = update { it.copy(sections = it.sections + (id to on)) }
    fun setIncludeKeys(on: Boolean) = update { it.copy(includeKeys = on) }
    fun togglePick(kind: String, id: String) = update { s ->
        val all = (if (kind == "projects") s.estimate?.projects else s.estimate?.agents).orEmpty().map { it.id }.toSet()
        val current = (if (kind == "projects") s.pickedProjects else s.pickedAgents) ?: all
        val next = if (id in current) current - id else current + id
        if (next.isEmpty()) return@update s.copy(message = "Keep at least one, or turn the section off.")
        val stored = if (next == all) null else next
        if (kind == "projects") s.copy(pickedProjects = stored) else s.copy(pickedAgents = stored)
    }
    fun dismissMessage() = update { it.copy(message = null) }

    /** Checks the passphrase pair before the system Save-as dialog opens; returns an error to show. */
    fun checkExportPassphrase(first: String, second: String): String? = when {
        !_state.value.includeKeys -> null
        first.codePointCount(0, first.length) < 10 -> "The passphrase needs at least 10 characters."
        first != second -> "The two passphrases are different."
        else -> null
    }

    fun suggestedFileName(): String = "pocketagents-backup-${java.time.LocalDate.now()}.zip"

    /** After the owner picked where to save: ask the runtime to build the backup. */
    fun export(target: Uri?, passphrase: String?) {
        val client = transport
        if (client == null || !connected) { update { it.copy(export = ExportPhase.Failed("Your agents are starting. Try again in a moment.")) }; return }
        exportTarget = target
        val s = _state.value
        val payload = buildExportPayload(s, passphrase, context?.let { BackupAppPrefs.read(it) })
        update { it.copy(export = ExportPhase.Running(0, 0), progress = null) }
        client.send(if (s.includeKeys) "workspace.export.keys" else "workspace.export", payload)
    }

    private fun copyExport(phase: ExportPhase.Copying) {
        val target = exportTarget
        val ctx = context
        val client = transport
        if (target == null || ctx == null) {
            update { it.copy(export = ExportPhase.Done(phase.bytes, "staging", it.includeKeys, emptyList())) }
            return
        }
        io.execute {
            val result = runCatching {
                val source = File(stagingDir, "${phase.stagingId}.zip")
                require(source.canonicalPath.startsWith(stagingDir!!.canonicalPath + File.separator)) { "unexpected staging path" }
                ctx.contentResolver.openOutputStream(target, "wt").use { out ->
                    requireNotNull(out) { "cannot open the chosen file" }
                    source.inputStream().use { it.copyTo(out, 256 * 1024) }
                }
                displayName(ctx, target)
            }
            runOnMainThread {
                client?.send("workspace.backup.cancel", JSONObject().put("stagingId", phase.stagingId))
                result.fold(
                    onSuccess = { name -> update { it.copy(export = ExportPhase.Done(phase.bytes, name, it.includeKeys, emptyList())) } },
                    onFailure = { update { it.copy(export = ExportPhase.Failed("Could not write the file. Nothing was saved.")) } },
                )
            }
        }
    }

    fun cancelExport() {
        transport?.send("workspace.backup.cancel", JSONObject())
        update { it.copy(export = ExportPhase.Idle, progress = null, message = "Export cancelled. Nothing was saved.") }
    }

    fun resetExport() = update { it.copy(export = ExportPhase.Idle) }

    // ------------------------------------------------------------ import

    fun startImport(source: Uri) {
        val ctx = context ?: return
        val client = transport
        if (client == null || !connected) { update { it.copy(import = ImportPhase.Failed("Your agents are starting. Try again in a moment.")) }; return }
        val id = UUID.randomUUID().toString()
        update { it.copy(import = ImportPhase.Copying, importStagingId = id, importFileName = null) }
        io.execute {
            val result = runCatching {
                val dir = stagingDir!!.apply { mkdirs() }
                val dest = File(dir, "$id.zip")
                var total = 0L
                ctx.contentResolver.openInputStream(source).use { input ->
                    requireNotNull(input) { "cannot open the file" }
                    dest.outputStream().use { out ->
                        val buf = ByteArray(256 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            total += n
                            if (total > MAX_BACKUP_BYTES) error("larger than 4 GB")
                            out.write(buf, 0, n)
                        }
                    }
                }
                displayName(ctx, source)
            }
            runOnMainThread {
                result.fold(
                    onSuccess = { name ->
                        update { it.copy(import = ImportPhase.Checking, importFileName = name) }
                        transport?.send("workspace.import.inspect", JSONObject().put("stagingId", id))
                    },
                    onFailure = {
                        File(stagingDir, "$id.zip").delete()
                        update { s -> s.copy(import = ImportPhase.Failed("Could not read that file (${it.message ?: "unknown error"})."), importStagingId = null) }
                    },
                )
            }
        }
    }

    fun setImportSection(id: String, on: Boolean) = update { it.copy(importOff = if (on) it.importOff - id else it.importOff + id) }
    fun setMode(mode: String) = update { it.copy(mode = if (mode == "replace") "replace" else "merge") }
    fun setUseSettings(on: Boolean) = update { it.copy(useSettings = on) }
    fun skipKeys() = update { it.copy(skipKeys = true, passphraseError = null) }

    fun applyImport(passphrase: String?) {
        val s = _state.value
        val preview = s.import as? ImportPhase.Preview ?: return
        val stagingId = s.importStagingId ?: return
        val client = transport ?: return
        val withKeys = preview.preview.keysPresent && !s.skipKeys
        if (withKeys && passphrase.isNullOrEmpty()) { update { it.copy(passphraseError = "Type the passphrase, or skip keys.") }; return }
        val payload = buildApplyPayload(s, stagingId, if (withKeys) passphrase else null, if (s.mode == "replace") context?.let { BackupAppPrefs.read(it) } else null)
        update { it.copy(import = ImportPhase.Running, previewBeforeApply = preview, passphraseError = null, progress = null) }
        client.send(if (withKeys) "workspace.import.apply.keys" else "workspace.import.apply", payload)
    }

    fun closeImport() {
        _state.value.importStagingId?.let { transport?.send("workspace.backup.cancel", JSONObject().put("stagingId", it)) }
        update { it.copy(import = ImportPhase.Idle, importStagingId = null, previewBeforeApply = null, passphraseError = null) }
    }

    fun undo() {
        val client = transport ?: return
        update { it.copy(undoing = true) }
        client.send("workspace.backup.undo", JSONObject())
    }

    /** Provider keys → Android Keystore; preferences → SharedPreferences. Off the main thread. */
    private fun persistImported(keys: JSONObject?, prefs: JSONObject?) {
        val keyPairs = keys?.let { k -> k.keys().asSequence().mapNotNull { name -> (k.opt(name) as? String)?.let { name to it } }.toList() }.orEmpty()
        val ctx = context
        io.execute {
            var failed = 0
            for ((provider, key) in keyPairs) {
                runCatching { (keyStore ?: ctx?.let { c -> { p: String, v: String -> AndroidProviderCredentialStore(c).save(p, v) } })?.invoke(provider, key) }
                    .onFailure { failed++ }
            }
            if (prefs != null && ctx != null) runCatching { BackupAppPrefs.apply(ctx, BackupAppPrefs.fromJson(prefs)) }
            if (failed > 0) runOnMainThread { update { it.copy(message = "$failed key${if (failed == 1) "" else "s"} could not be saved to secure storage. Add ${if (failed == 1) "it" else "them"} again in Providers.") } }
        }
    }

    fun disconnect() {
        ++generation
        connected = false
        transport?.disconnect()
        transport = null
    }

    companion object {
        const val STAGING_DIR = "pocketagents-backup"
        const val MAX_BACKUP_BYTES = 4L * 1024 * 1024 * 1024
        private val sharedIo by lazy { Executors.newSingleThreadExecutor { r -> Thread(r, "backup-io").apply { isDaemon = true } } }

        fun create(context: Context): BackupViewModel = BackupViewModel(null, context.applicationContext, sharedIo, null)

        fun createForTest(transport: BridgeTransport, keyStore: (String, String) -> Unit = { _, _ -> }): BackupViewModel =
            BackupViewModel(transport, null, Executor { it.run() }, keyStore)

        fun buildExportPayload(s: BackupUiState, passphrase: String?, prefs: BackupAppPrefs.Snapshot?): JSONObject {
            val sections = BACKUP_SECTIONS.filter { s.sections[it] == true }
            val p = JSONObject().put("sections", JSONArray(sections))
            s.pickedProjects?.let { p.put("projectIds", JSONArray(it.sorted())) }
            s.pickedAgents?.let { p.put("agentIds", JSONArray(it.sorted())) }
            if (s.includeKeys) p.put("withKeys", true).put("passphrase", passphrase ?: "")
            if (prefs != null && "appPrefs" in sections) {
                p.put("appPrefs", BackupAppPrefs.toJson(prefs))
                if (BackupAppPrefs.writingAssistOn(prefs)) p.put("redo", JSONArray(listOf("writing_assist_accessibility")))
            }
            return p
        }

        fun buildApplyPayload(s: BackupUiState, stagingId: String, passphrase: String?, currentPrefs: BackupAppPrefs.Snapshot?): JSONObject {
            val preview = (s.import as? ImportPhase.Preview)?.preview
            val present = preview?.sections?.map { it.first }.orEmpty() + (if (preview?.keysPresent == true) listOf("keys") else emptyList())
            val sections = present.filter { it !in s.importOff && (it != "keys" || passphrase != null) }
            val p = JSONObject().put("stagingId", stagingId).put("mode", s.mode).put("sections", JSONArray(sections))
                .put("useBackupSettings", s.useSettings)
            if (passphrase != null) p.put("passphrase", passphrase) else p.put("skipKeys", true)
            if (currentPrefs != null) p.put("currentAppPrefs", BackupAppPrefs.toJson(currentPrefs))
            return p
        }

        private fun displayName(ctx: Context, uri: Uri): String =
            runCatching {
                ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                    if (c.moveToFirst()) c.getString(0) else null
                }
            }.getOrNull() ?: uri.lastPathSegment ?: "the chosen file"
    }
}
