package com.pocketagents.ui.projects.detail

import com.pocketagents.ui.FakeTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class ProjectDetailViewModelTest {
    private val transport = FakeTransport()

    private class MemorySinks : TransferSinks {
        val written = java.io.ByteArrayOutputStream()
        var finished = false
        var aborted = false
        private val sink = object : TransferSink {
            override fun write(bytes: ByteArray) { written.write(bytes) }
            override fun finish() { finished = true }
            override fun abort() { aborted = true }
        }
        override fun share(name: String) = sink to "/cache/shared/x/$name"
        override fun save(uri: String) = sink
    }

    private val sinks = MemorySinks()
    private fun vm(now: Long = 1_000_000_000_000L) =
        ProjectDetailViewModel.createForTest(transport, sinks) { now }.also { it.connect(); it.open("p1") }

    private fun listing(vararg paths: String, next: Int? = null) = JSONObject().put("ok", true).put("projectId", "p1").put("type", "git_repo")
        .put("files", JSONArray(paths.map { JSONObject().put("path", it).put("size", 4).put("mtime", 1) }))
        .put("nextCursor", next ?: JSONObject.NULL).put("truncated", false)

    private fun chunk(path: String, offset: Long, bytes: ByteArray, size: Long, eof: Boolean) = JSONObject().put("ok", true).put("projectId", "p1")
        .put("path", path).put("offset", offset).put("size", size).put("eof", eof).put("data", Base64.getEncoder().encodeToString(bytes))

    private fun chats(vararg ids: String, archived: Boolean = false) = JSONObject().put("ok", true).put("projectId", "p1").put("archived", archived)
        .put("sessions", JSONArray(ids.map { JSONObject().put("id", it).put("agentId", "dev").put("title", "Chat $it").put("messageCount", 2).put("lastMessageAt", 10) }))

    @Test
    fun `opening a project lists its files across pages and both chat lists`() {
        val vm = vm()
        assertEquals(0, transport.last("projects.files.list")!!.payload.getInt("cursor"))
        assertEquals(2, transport.sent.count { it.type == "sessions.list" })
        assertTrue(transport.sent.last { it.type == "sessions.list" }.payload.getBoolean("archived"))
        vm.handleFrame("projects.files.list", listing("a.txt", next = 1))
        assertNull(vm.uiState.files)
        assertEquals(1, transport.last("projects.files.list")!!.payload.getInt("cursor"))
        vm.handleFrame("projects.files.list", listing("src/b.kt"))
        assertEquals(listOf("a.txt", "src/b.kt"), vm.uiState.files!!.map { it.path })
        assertFalse(vm.uiState.filesLoading)
        // Another project's frames are ignored.
        vm.handleFrame("sessions.listed", chats("x").put("projectId", "other"))
        assertNull(vm.uiState.chats)
        vm.handleFrame("sessions.listed", chats("s1"))
        vm.handleFrame("sessions.listed", chats("s2", archived = true))
        assertEquals(listOf("s1"), vm.uiState.chats!!.map { it.id })
        assertTrue(vm.uiState.archivedChats!!.single().archived)
    }

    @Test
    fun `a refused listing shows a sentence and keeps the screen usable`() {
        val vm = vm()
        vm.handleFrame("projects.files.list", JSONObject().put("ok", false).put("projectId", "p1").put("reason", "PROJECT_TYPE_RESTRICTED"))
        assertEquals("This project keeps notes only and does not hold files.", vm.uiState.filesError)
        assertEquals(emptyList<ProjectFile>(), vm.uiState.files)
    }

    @Test
    fun `back walks up - viewer, search, folder, then leaves`() {
        val vm = vm()
        vm.handleFrame("projects.files.list", listing("src/util/a.kt"))
        vm.openDir("src/util")
        vm.setQuery("a")
        vm.openFile(vm.uiState.files!!.single())
        assertTrue(vm.navigateUp()); assertNull(vm.uiState.viewer)
        assertTrue(vm.navigateUp()); assertEquals("", vm.uiState.query)
        assertTrue(vm.navigateUp()); assertEquals("src", vm.uiState.dir)
        assertTrue(vm.navigateUp()); assertEquals("", vm.uiState.dir)
        assertFalse(vm.navigateUp())
    }

    @Test
    fun `a text file is read in chunks and shown`() {
        val vm = vm()
        val file = ProjectFile("notes.txt", 9, 0)
        vm.openFile(file)
        val first = transport.last("projects.files.get")!!.payload
        assertEquals(0L, first.getLong("offset"))
        assertEquals(ProjectDetailViewModel.CHUNK_BYTES, first.getInt("length"))
        vm.handleFrame("projects.files.get", chunk("notes.txt", 0, "hello".toByteArray(), 9, false))
        assertEquals(5L, transport.last("projects.files.get")!!.payload.getLong("offset"))
        assertTrue(vm.uiState.viewer!!.loading)
        vm.handleFrame("projects.files.get", chunk("notes.txt", 5, " you".toByteArray(), 9, true))
        val viewer = vm.uiState.viewer!!
        assertFalse(viewer.loading)
        assertEquals("hello you", viewer.text)
        assertEquals(FileKind.TEXT, viewer.kind)
        assertFalse(viewer.truncated)
    }

    @Test
    fun `unknown extensions are sniffed, known binaries are never downloaded`() {
        val vm = vm()
        vm.openFile(ProjectFile("blob.xyz", 3, 0))
        vm.handleFrame("projects.files.get", chunk("blob.xyz", 0, byteArrayOf(1, 0, 2), 3, true))
        assertEquals(FileKind.BINARY, vm.uiState.viewer!!.kind)
        val before = transport.sent.count { it.type == "projects.files.get" }
        vm.openFile(ProjectFile("out.zip", 3, 0))
        assertEquals(FileKind.BINARY, vm.uiState.viewer!!.kind)
        assertFalse(vm.uiState.viewer!!.loading)
        assertEquals(before, transport.sent.count { it.type == "projects.files.get" })
    }

    @Test
    fun `a failed read shows the reason`() {
        val vm = vm()
        vm.openFile(ProjectFile("gone.txt", 3, 0))
        vm.handleFrame("projects.files.get", JSONObject().put("ok", false).put("projectId", "p1").put("path", "gone.txt").put("reason", "NOT_FOUND"))
        assertEquals("The file is no longer there.", vm.uiState.viewer!!.error)
    }

    @Test
    fun `share copies the whole file, then hands it to the share sheet`() {
        val vm = vm()
        val file = ProjectFile("docs/a.md", 6, 0)
        vm.shareFile(file)
        assertEquals(FileTransferState("docs/a.md", TransferPurpose.SHARE, 0, 6), vm.uiState.transfer)
        vm.handleFrame("projects.files.get", chunk("docs/a.md", 0, "abc".toByteArray(), 6, false))
        assertEquals(3L, vm.uiState.transfer!!.received)
        vm.handleFrame("projects.files.get", chunk("docs/a.md", 3, "def".toByteArray(), 6, true))
        assertNull(vm.uiState.transfer)
        assertTrue(sinks.finished)
        assertEquals("abcdef", sinks.written.toString("UTF-8"))
        val ready = vm.uiState.shareReady!!
        assertEquals("a.md", ready.name)
        assertEquals("text/markdown", ready.mime)
        vm.consumeShare(ready.id)
        assertNull(vm.uiState.shareReady)
    }

    @Test
    fun `cancelling a save aborts the copy and ignores late chunks`() {
        val vm = vm()
        vm.saveFile(ProjectFile("big.bin", 10, 0), "content://doc/1")
        vm.handleFrame("projects.files.get", chunk("big.bin", 0, ByteArray(4), 10, false))
        vm.cancelTransfer()
        assertNull(vm.uiState.transfer)
        assertTrue(sinks.aborted)
        vm.handleFrame("projects.files.get", chunk("big.bin", 4, ByteArray(6), 10, true))
        assertFalse(sinks.finished)
        assertEquals(4, sinks.written.size())
    }

    @Test
    fun `a file cannot be read while the runtime is away`() {
        val vm = vm()
        transport.connected = false
        vm.openFile(ProjectFile("a.txt", 1, 0))
        assertNotNull(vm.uiState.viewer!!.error)
    }

    @Test
    fun `deleting a file needs confirm and drops it from the list`() {
        val vm = vm()
        vm.handleFrame("projects.files.list", listing("src/a.kt", "b.txt"))
        vm.openDir("src")
        vm.deleteFile(vm.uiState.files!!.first { it.path == "src/a.kt" })
        val sent = transport.last("projects.files.delete")!!.payload
        assertTrue(sent.getBoolean("confirm"))
        vm.handleFrame("projects.files.delete", JSONObject().put("ok", true).put("projectId", "p1").put("path", "src/a.kt"))
        assertEquals(listOf("b.txt"), vm.uiState.files!!.map { it.path })
        assertEquals("", vm.uiState.dir)
        assertEquals("Deleted a.kt", vm.uiState.notice)
    }

    @Test
    fun `rename trims, refuses blank and closes on success`() {
        val vm = vm()
        val chat = ProjectChat("s1", "dev", "Old", 2, 10, false)
        vm.openChatActions("p1", chat)
        vm.startRename()
        vm.renameChat("   ")
        assertEquals("Enter a name for the chat.", vm.uiState.chatActions!!.error)
        assertNull(transport.last("sessions.rename"))
        vm.renameChat("  New   name ")
        assertEquals("New name", transport.last("sessions.rename")!!.payload.getString("title"))
        vm.handleFrame("sessions.rename", JSONObject().put("ok", true).put("sessionId", "s1").put("title", "New name"))
        assertNull(vm.uiState.chatActions)
        assertEquals("Renamed to New name", vm.uiState.notice)
    }

    @Test
    fun `archive toggles by the chat's state`() {
        val vm = vm()
        vm.openChatActions("p1", ProjectChat("s1", "dev", "T", 2, 10, true))
        vm.toggleArchive()
        assertFalse(transport.last("sessions.archive")!!.payload.getBoolean("archived"))
        vm.handleFrame("sessions.archive", JSONObject().put("ok", true).put("sessionId", "s1").put("archived", false))
        assertEquals("Unarchived T", vm.uiState.notice)
    }

    private fun preview(busy: Boolean = false, older: Long? = null) = JSONObject().put("ok", true).put("projectId", "p1")
        .put("sessions", JSONArray().put(JSONObject().put("sessionId", "s1").put("title", "T").put("messages", 3).put("busy", busy)
            .put("work", JSONObject().put("branch", "pa/dev/s1").put("ahead", 2).put("dirty", 0).put("live", true))))
        .apply { if (older != null) put("olderThan", older) }

    @Test
    fun `delete asks what is lost first, then needs confirm`() {
        val vm = vm()
        vm.openChatActions("p1", ProjectChat("s1", "dev", "T", 3, 10, false))
        vm.startDelete()
        assertEquals("s1", transport.last("sessions.deletePreview")!!.payload.getJSONArray("sessionIds").getString(0))
        vm.confirmDelete()
        assertNull(transport.last("sessions.delete"))
        vm.handleFrame("sessions.deletePreview", preview())
        assertEquals(2, vm.uiState.chatActions!!.preview!!.commits)
        vm.confirmDelete()
        assertTrue(transport.last("sessions.delete")!!.payload.getBoolean("confirm"))
        vm.handleFrame("sessions.delete", JSONObject().put("ok", true).put("projectId", "p1").put("deleted", JSONArray().put("s1")).put("failed", JSONArray()))
        assertNull(vm.uiState.chatActions)
        assertEquals("Deleted T", vm.uiState.notice)
    }

    @Test
    fun `a busy chat cannot be deleted, a failed delete keeps the sheet`() {
        val vm = vm()
        vm.openChatActions("p1", ProjectChat("s1", "dev", "T", 3, 10, false))
        vm.startDelete()
        vm.handleFrame("sessions.deletePreview", preview(busy = true))
        vm.confirmDelete()
        assertNull(transport.last("sessions.delete"))
        vm.handleFrame("sessions.deletePreview", preview())
        vm.confirmDelete()
        vm.handleFrame("sessions.delete", JSONObject().put("ok", true).put("projectId", "p1").put("deleted", JSONArray())
            .put("failed", JSONArray().put(JSONObject().put("sessionId", "s1").put("reason", "SESSION_BUSY"))))
        assertEquals("The chat is working right now. Stop it first.", vm.uiState.chatActions!!.error)
    }

    @Test
    fun `delete older than previews by cutoff and deletes what the preview named`() {
        val now = 1_000_000_000_000L
        val vm = vm(now)
        vm.openOlderDelete(7)
        assertEquals(now - 7 * ProjectDetailViewModel.DAY_MS, transport.last("sessions.deletePreview")!!.payload.getLong("olderThan"))
        assertTrue(vm.uiState.olderDelete!!.loading)
        vm.handleFrame("sessions.deletePreview", preview(older = now - 7 * ProjectDetailViewModel.DAY_MS))
        assertFalse(vm.uiState.olderDelete!!.loading)
        vm.confirmOlderDelete()
        assertEquals("s1", transport.last("sessions.delete")!!.payload.getJSONArray("sessionIds").getString(0))
        vm.handleFrame("sessions.delete", JSONObject().put("ok", true).put("projectId", "p1").put("deleted", JSONArray().put("s1")).put("failed", JSONArray()))
        assertNull(vm.uiState.olderDelete)
        assertEquals("Deleted 1 chat", vm.uiState.notice)
    }

    @Test
    fun `a chat change elsewhere reloads the lists`() {
        val vm = vm()
        val before = transport.sent.count { it.type == "sessions.list" }
        vm.handleFrame("sessions.changed", JSONObject().put("projectId", "other").put("change", "deleted"))
        assertEquals(before, transport.sent.count { it.type == "sessions.list" })
        vm.handleFrame("sessions.changed", JSONObject().put("projectId", "p1").put("change", "deleted"))
        assertEquals(before + 2, transport.sent.count { it.type == "sessions.list" })
    }

    @Test
    fun `switching project starts clean`() {
        val vm = vm()
        vm.handleFrame("projects.files.list", listing("a.txt"))
        vm.openDir("x")
        vm.open("p2")
        assertEquals("p2", vm.uiState.projectId)
        assertNull(vm.uiState.files)
        assertEquals("", vm.uiState.dir)
        assertEquals("p2", transport.last("projects.files.list")!!.payload.getString("projectId"))
    }
}
