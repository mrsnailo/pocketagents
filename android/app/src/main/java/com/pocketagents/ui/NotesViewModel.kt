package com.pocketagents.ui

import android.content.Context
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * Bridge-backed view model for the Memory screen.
 *
 * Search runs against the runtime FTS5 index (`notes.search`); saves use
 * `notes.upsert`, edits use `notes.supersede`, deletes use `notes.delete`.
 */
class NotesViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
    private val onWake: () -> Unit,
) {
    private var _uiState = NotesUiState()
    val uiState: NotesUiState
        get() = _uiState

    private val observers = mutableListOf<(NotesUiState) -> Unit>()
    private val configIo: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private val reconnectScheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private var pendingReconnect: java.util.concurrent.ScheduledFuture<*>? = null
    private var reconnecting = false
    private val pendingMutations = ArrayDeque<Pair<String, JSONObject>>()
    private var searchSeq = 0
    private var projectId: String? = null

    fun setProject(id: String) { projectId = id.takeIf { it.isNotBlank() } }

    fun observeState(listener: (NotesUiState) -> Unit) {
        runOnMainThread {
            observers.add(listener)
            listener(_uiState)
        }
    }

    private fun updateSync(fn: (NotesUiState) -> NotesUiState) {
        _uiState = fn(_uiState)
        val snapshot = _uiState
        observers.forEach { it(snapshot) }
    }

    private fun updateOnMain(fn: (NotesUiState) -> NotesUiState) = runOnMainThread { updateSync(fn) }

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
        configIo.execute {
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
                pendingReconnect?.cancel(false)
                pendingReconnect = null
                reconnecting = false
                if (transport !== client) return@runOnMainThread
                flushPendingMutations()
                search(_uiState.query)
            }
        }
        client.onMessage = { type, payload, _ -> runOnMainThread { handleIncomingFrame(type, payload) } }
        client.onError = { _, _, retryable ->
            runOnMainThread { if (!retryable) scheduleReconnect() }
        }
        client.onDisconnected = { runOnMainThread { } }
    }

    private fun scheduleReconnect() {
        if (reconnecting || context == null) return
        reconnecting = true
        pendingReconnect = reconnectScheduler.schedule({
            reconnecting = false
            val (port, token) = readBridgeConfig(context)
            runOnMainThread {
                val client = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                transport = client
                wire(client)
                client.connect()
            }
        }, 2, TimeUnit.SECONDS)
    }

    fun disconnect() {
        pendingReconnect?.cancel(false)
        pendingReconnect = null
        reconnecting = false
        transport?.disconnect()
        transport = null
        configIo.shutdown()
        reconnectScheduler.shutdown()
    }

    fun handleIncomingFrame(type: String, payload: JSONObject) {
        when (type) {
            "notes.results" -> {
                if (payload.has("clientSeq") && payload.optInt("clientSeq") != searchSeq) return
                if (projectId != null && payload.optString("projectId") != projectId) return
                val array = payload.optJSONArray("results") ?: JSONArray()
                val notes = mutableListOf<NoteItem>()
                for (i in 0 until array.length()) array.optJSONObject(i)?.let { notes.add(toNoteItem(it)) }
                updateSync { it.copy(notes = notes) }
            }
            "notes.upserted", "notes.superseded" -> {
                val note = toNoteItem(payload)
                if (note.id.isNotEmpty()) upsertLocal(note, payload.optString("originalId", ""))
            }
            "notes.deleted" -> {
                val id = payload.optString("id", "")
                updateSync { state ->
                    state.copy(
                        notes = state.notes.filterNot { it.id == id },
                        openNote = state.openNote?.takeIf { it.id != id },
                    )
                }
            }
            "error" -> updateSync { it.copy(isEditorOpen = false) }
        }
    }

    private fun upsertLocal(note: NoteItem, originalId: String) {
        updateSync { state ->
            val remaining = state.notes.filterNot { it.id == note.id || it.id == originalId || it.supersededBy == note.id }
            state.copy(
                notes = (remaining + note).sortedByDescending { it.updatedAt },
                openNote = if (state.openNote?.id == originalId) note else state.openNote,
            )
        }
    }

    private fun toNoteItem(obj: JSONObject): NoteItem {
        val tags = mutableListOf<String>()
        obj.optJSONArray("tags")?.let { arr ->
            for (i in 0 until arr.length()) {
                val tag = arr.optString(i, "")
                if (tag.isNotEmpty()) tags.add(tag)
            }
        }
        return NoteItem(
            id = obj.optString("id", ""),
            title = obj.optString("title", ""),
            body = obj.optString("body", obj.optString("content", "")),
            tags = tags,
            source = obj.optString("source", "agent"),
            supersededBy = if (obj.isNull("supersededBy")) null else obj.optString("supersededBy").takeIf { it.isNotEmpty() },
            updatedAt = obj.optLong("updatedAt", 0L),
            projectId = obj.optString("projectId").takeIf { it.isNotBlank() },
            path = obj.optString("path", ""),
        )
    }

    // ---- search + UI state ----

    fun onQueryChange(query: String) {
        updateSync { NotesScreenState.withQuery(it, query) }
        search(query)
    }

    fun onTagSelected(tag: String) {
        updateSync { NotesScreenState.withTagFilter(it, tag) }
    }

    fun onScopeSelected(scope: String) {
        updateSync { NotesScreenState.withScope(it, scope) }
    }

    fun onSelectNote(note: NoteItem) = updateSync { NotesScreenState.selectNote(it, note) }

    fun onClearSelection() = updateSync { NotesScreenState.clearSelection(it) }

    fun onNewNote() = updateSync { NotesScreenState.openEditor(it, null) }

    fun onEditNote(note: NoteItem) = updateSync { NotesScreenState.openEditor(it, note) }

    fun onDismissEditor() = updateSync { NotesScreenState.closeEditor(it) }

    fun refresh() = search(_uiState.query)

    private fun search(query: String) {
        onWake()
        searchSeq += 1
        val payload = JSONObject().apply {
            put("query", query)
            put("mode", "fts")
            put("limit", 50)
            put("clientSeq", searchSeq)
            projectId?.let { put("projectId", it) }
        }
        transport?.send("notes.search", payload)
    }

    private fun sendMutation(type: String, payload: JSONObject) {
        projectId?.let { payload.put("projectId", it) }
        pendingMutations.addLast(type to payload)
        onWake()
        flushPendingMutations()
    }

    private fun flushPendingMutations() {
        val client = transport ?: return
        while (client.isConnected() && pendingMutations.isNotEmpty()) {
            val (type, payload) = pendingMutations.removeFirst()
            client.send(type, payload)
        }
    }

    // ---- mutations ----

    fun saveNote(title: String, body: String, tags: List<String>, source: String, supersedes: String?) {
        val tagArray = JSONArray().apply { tags.forEach { put(it) } }
        val payload = JSONObject().apply {
            put("title", title)
            put("content", body)
            put("body", body)
            put("tags", tagArray)
            put("source", source)
        }
        if (supersedes != null) {
            payload.put("originalId", supersedes)
            sendMutation("notes.supersede", payload)
        } else {
            payload.put("id", UUID.randomUUID().toString())
            sendMutation("notes.upsert", payload)
        }
        updateSync { NotesScreenState.closeEditor(it) }
    }

    fun deleteNote(id: String) {
        sendMutation("notes.delete", JSONObject().put("id", id))
        updateSync { state ->
            state.copy(
                notes = state.notes.filterNot { it.id == id },
                openNote = state.openNote?.takeIf { it.id != id },
            )
        }
    }

    companion object {
        @JvmStatic
        fun create(context: Context, onWake: () -> Unit = {}): NotesViewModel =
            NotesViewModel(null, context, onWake)

        @JvmStatic
        fun createForTest(transport: BridgeTransport, onWake: () -> Unit = {}): NotesViewModel =
            NotesViewModel(transport, null, onWake)
    }
}
