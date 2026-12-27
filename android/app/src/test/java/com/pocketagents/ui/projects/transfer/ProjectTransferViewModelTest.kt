package com.pocketagents.ui.projects.transfer

import com.pocketagents.ui.FakeTransport
import com.pocketagents.ui.projects.detail.TransferSink
import com.pocketagents.ui.projects.detail.TransferSinks
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.Base64
import java.util.zip.ZipInputStream

class ProjectTransferViewModelTest {
    private val transport = FakeTransport()

    private class MemorySource(val name: String, val content: Map<String, ByteArray>, val excluded: Int = 0) : ImportSource {
        val opened = mutableListOf<String>()
        var failOn: String? = null
        override fun scanFolder(treeUri: String, isExcluded: (String) -> Boolean, cancelled: () -> Boolean): ScannedFolder {
            val kept = content.filterKeys { !isExcluded(it) }
            return ScannedFolder(name, kept.map { SourceFile(it.key, it.value.size.toLong(), it.key) }, excluded + content.size - kept.size)
        }
        override fun describe(uris: List<String>) = uris.map { SourceFile(it, content.getValue(it).size.toLong(), it) }
        override fun open(ref: String): InputStream {
            if (ref == failOn) throw java.io.IOException("gone")
            opened += ref
            return ByteArrayInputStream(content.getValue(ref))
        }
    }

    private class MemorySinks : TransferSinks {
        val written = ByteArrayOutputStream()
        var finished = false
        var aborted = false
        var savedTo: String? = null
        private val sink = object : TransferSink {
            override fun write(bytes: ByteArray) { written.write(bytes) }
            override fun finish() { finished = true }
            override fun abort() { aborted = true }
        }
        override fun share(name: String) = sink to "/cache/shared/x/$name"
        override fun save(uri: String): TransferSink { savedTo = uri; return sink }
    }

    private val sinks = MemorySinks()
    private var projectsChanged = 0
    private val filesChanged = mutableListOf<String>()

    private fun vm(source: ImportSource?) = ProjectTransferViewModel.createForTest(transport, source, sinks).also {
        it.onProjectsChanged = { projectsChanged++ }
        it.onFilesChanged = { id -> filesChanged += id }
        it.connect()
    }

    private fun created(id: String = "p9", name: String = "my-app") =
        JSONObject().put("ok", true).put("project", JSONObject().put("id", id).put("name", name).put("type", "git_repo"))

    private fun putOk(vm: ProjectTransferViewModel) {
        val frame = transport.last("projects.files.put")!!.payload
        vm.handleFrame("projects.files.put", JSONObject().put("ok", true).put("projectId", frame.getString("projectId")).put("path", frame.getString("path")).put("size", 1))
    }

    private fun puts() = transport.sent.filter { it.type == "projects.files.put" }.map { it.payload }
    private fun bytes(n: Int, seed: Int = 1) = ByteArray(n) { ((it * 31 + seed) % 251).toByte() }

    @Test
    fun `a folder becomes a new git project, uploaded in order and committed once`() {
        val source = MemorySource("my-app", linkedMapOf(
            "src/main.kt" to "fun main() {}".toByteArray(),
            "README.md" to "# hi".toByteArray(),
            ".env" to "KEY=1".toByteArray(),
            ".git/config" to "x".toByteArray(),
            "node_modules/a/index.js" to "x".toByteArray(),
            "empty.txt" to ByteArray(0),
        ))
        val vm = vm(source)
        vm.importFolder("content://tree/1", listOf("Default"))
        val create = transport.last("projects.create")!!.payload
        assertEquals("my-app", create.getString("name"))
        assertEquals("git_repo", create.getString("type"))
        assertEquals(TransferPhase.PREPARING, vm.uiState.job!!.phase)
        assertEquals(3, vm.uiState.job!!.total)
        assertTrue(puts().isEmpty())

        vm.handleFrame("projects.created", created())
        assertEquals(1, projectsChanged)
        assertEquals("p9", vm.uiState.job!!.projectId)
        assertEquals("README.md", puts().single().getString("path"))
        assertEquals(0, puts().single().getLong("offset"))
        assertEquals("# hi", String(Base64.getDecoder().decode(puts().single().getString("data"))))
        putOk(vm)
        // An empty file is still created, with one empty chunk.
        assertEquals("empty.txt", puts()[1].getString("path"))
        assertEquals("", puts()[1].getString("data"))
        putOk(vm)
        assertEquals(2, vm.uiState.job!!.done)
        putOk(vm)
        assertEquals(listOf("README.md", "empty.txt", "src/main.kt"), puts().map { it.getString("path") })
        assertFalse(source.opened.any { it.startsWith(".git") || it.startsWith("node_modules") || it == ".env" })

        val finish = transport.last("projects.import.finish")!!.payload
        assertEquals("p9", finish.getString("projectId"))
        assertEquals("Import my-app from phone storage", finish.getString("message"))
        assertEquals(TransferPhase.FINISHING, vm.uiState.job!!.phase)
        assertFalse(vm.uiState.job!!.canCancel)
        vm.cancel()
        assertNotNull(vm.uiState.job)

        vm.handleFrame("projects.import.finished", JSONObject().put("ok", true).put("projectId", "p9").put("files", 3).put("commit", "abc"))
        assertNull(vm.uiState.job)
        val result = vm.uiState.result!!
        assertEquals("Imported my-app", result.head)
        assertEquals("p9", result.projectId)
        assertTrue(result.text, result.text.startsWith("3 files, 17 B, saved as one commit."))
        assertTrue(result.text, result.text.contains("Skipped: 3 excluded"))
        assertEquals(2, projectsChanged)
        vm.dismissResult()
        assertNull(vm.uiState.result)
    }

    @Test
    fun `a taken project name gets a number and a refused create ends the import`() {
        val vm = vm(MemorySource("my-app", mapOf("a.txt" to "a".toByteArray())))
        vm.importFolder("content://tree/1", listOf("my-app"))
        assertEquals("my-app 2", transport.last("projects.create")!!.payload.getString("name"))
        vm.handleFrame("projects.created", JSONObject().put("ok", false).put("reason", "DUPLICATE_PROJECT_NAME: taken"))
        assertNull(vm.uiState.job)
        assertEquals("A project named my-app 2 already exists.", vm.uiState.notice)
        assertNull(transport.last("projects.import.abort"))
    }

    @Test
    fun `a large file goes up in 512 KB chunks at rising offsets`() {
        val big = bytes(ImportRules.CHUNK_BYTES * 2 + 100)
        val exact = bytes(ImportRules.CHUNK_BYTES, seed = 7)
        val vm = vm(MemorySource("d", linkedMapOf("big.bin" to big, "exact.bin" to exact)))
        vm.importFolder("content://tree/1", emptyList())
        vm.handleFrame("projects.created", created(name = "d"))
        putOk(vm); putOk(vm); putOk(vm)
        val first = puts().filter { it.getString("path") == "big.bin" }
        assertEquals(listOf(0L, ImportRules.CHUNK_BYTES.toLong(), ImportRules.CHUNK_BYTES * 2L), first.map { it.getLong("offset") })
        assertArrayEquals(big, first.fold(ByteArray(0)) { acc, p -> acc + Base64.getDecoder().decode(p.getString("data")) })
        assertEquals(big.size.toLong(), vm.uiState.job!!.bytesDone)
        // A file of exactly one chunk is one frame; the empty read after it sends nothing.
        putOk(vm)
        assertEquals(1, puts().count { it.getString("path") == "exact.bin" })
        assertNotNull(transport.last("projects.import.finish"))
    }

    @Test
    fun `cancelling an import removes the half-copied project`() {
        val vm = vm(MemorySource("my-app", linkedMapOf("a.txt" to "a".toByteArray(), "b.txt" to "b".toByteArray())))
        vm.importFolder("content://tree/1", emptyList())
        vm.handleFrame("projects.created", created())
        putOk(vm)
        vm.cancel()
        assertNull(vm.uiState.job)
        assertEquals("Import cancelled. Copied files were removed.", vm.uiState.notice)
        val delete = transport.last("projects.import.abort")!!.payload
        assertEquals("p9", delete.getString("projectId"))
        assertTrue(delete.getBoolean("confirm"))
        // A late reply for the cancelled run sends nothing more.
        val sentBefore = transport.sent.size
        vm.handleFrame("projects.files.put", JSONObject().put("ok", true).put("projectId", "p9").put("path", "b.txt"))
        assertEquals(sentBefore, transport.sent.size)
        assertNull(transport.last("projects.import.finish"))
        vm.handleFrame("projects.import.aborted", JSONObject().put("ok", true).put("projectId", "p9"))
        assertEquals(2, projectsChanged)
    }

    @Test
    fun `a refused chunk or an unreadable file fails the import and removes the project`() {
        val source = MemorySource("my-app", linkedMapOf("a.txt" to "a".toByteArray(), "b.txt" to "b".toByteArray()))
        val vm = vm(source)
        vm.importFolder("content://tree/1", emptyList())
        vm.handleFrame("projects.created", created())
        vm.handleFrame("projects.files.put", JSONObject().put("ok", false).put("reason", "DISK_FULL").put("projectId", "p9").put("path", "a.txt"))
        assertEquals("a.txt: There is not enough free space on the phone. The half-copied project was removed.", vm.uiState.notice)
        assertNotNull(transport.last("projects.import.abort"))

        source.failOn = "b.txt"
        vm.importFolder("content://tree/1", emptyList())
        vm.handleFrame("projects.created", created(id = "p10"))
        putOk(vm)
        assertEquals("b.txt could not be read. The half-copied project was removed.", vm.uiState.notice)
        assertEquals("p10", transport.last("projects.import.abort")!!.payload.getString("projectId"))
    }

    @Test
    fun `a folder with nothing to import is refused before a project is made`() {
        val vm = vm(MemorySource("secrets", mapOf(".env" to "K=1".toByteArray())))
        vm.importFolder("content://tree/1", emptyList())
        assertNull(vm.uiState.job)
        assertTrue(vm.uiState.notice!!.startsWith("Nothing to import"))
        assertNull(transport.last("projects.create"))
    }

    @Test
    fun `a lost connection ends the import and removes the project once reconnected`() {
        val vm = vm(MemorySource("my-app", mapOf("a.txt" to "a".toByteArray())))
        vm.importFolder("content://tree/1", emptyList())
        vm.handleFrame("projects.created", created())
        transport.disconnect()
        assertNull(vm.uiState.job)
        assertTrue(vm.uiState.notice!!.startsWith("Lost the connection to your agents."))
        assertNull(transport.last("projects.import.abort"))
        transport.ready()
        assertEquals("p9", transport.last("projects.import.abort")!!.payload.getString("projectId"))
    }

    @Test
    fun `added files go into the open folder under free names and nothing is committed`() {
        val vm = vm(MemorySource("", mapOf("notes.txt" to "new".toByteArray(), "pic.png" to bytes(10), ".env" to "K".toByteArray())))
        vm.addFiles("p1", "docs", listOf("notes.txt", "pic.png", ".env"), listOf("docs/notes.txt", "notes (2).txt", "docs/sub/pic.png"))
        assertEquals("Adding 2 files", vm.uiState.job!!.title)
        assertEquals("docs/notes (2).txt", puts().single().getString("path"))
        assertEquals("p1", puts().single().getString("projectId"))
        putOk(vm)
        assertEquals("docs/pic.png", puts()[1].getString("path"))
        putOk(vm)
        assertNull(vm.uiState.job)
        assertNull(transport.last("projects.import.finish"))
        assertEquals("Added 2 files", vm.uiState.result!!.head)
        assertEquals("13 B copied into docs/. Skipped: 1 excluded (.git, node_modules, .env and similar).", vm.uiState.result!!.text)
        assertEquals(listOf("p1"), filesChanged)
    }

    @Test
    fun `two picked files with one name both land`() {
        val source = object : ImportSource {
            override fun scanFolder(treeUri: String, isExcluded: (String) -> Boolean, cancelled: () -> Boolean) = throw UnsupportedOperationException()
            override fun describe(uris: List<String>) = uris.map { SourceFile("a.txt", 1, it) }
            override fun open(ref: String): InputStream = ByteArrayInputStream(ref.toByteArray())
        }
        val vm = vm(source)
        vm.addFiles("p1", "", listOf("1", "2"), emptyList())
        putOk(vm); putOk(vm)
        assertEquals(listOf("a (2).txt", "a.txt"), puts().map { it.getString("path") }.sorted())
    }

    @Test
    fun `cancelling added files deletes the ones already copied`() {
        val vm = vm(MemorySource("", linkedMapOf("a.txt" to "a".toByteArray(), "b.txt" to "b".toByteArray(), "c.txt" to "c".toByteArray())))
        vm.addFiles("p1", "", listOf("a.txt", "b.txt", "c.txt"), emptyList())
        putOk(vm)
        vm.cancel()
        assertEquals("Cancelled. The files copied so far were removed.", vm.uiState.notice)
        val deletes = transport.sent.filter { it.type == "projects.files.delete" }.map { it.payload }
        assertEquals(listOf("a.txt", "b.txt"), deletes.map { it.getString("path") })
        assertTrue(deletes.all { it.getBoolean("confirm") && it.getString("projectId") == "p1" })
        assertEquals(listOf("p1"), filesChanged)
    }

    @Test
    fun `only one copy runs at a time and none starts while disconnected`() {
        val vm = vm(MemorySource("", mapOf("a.txt" to "a".toByteArray())))
        vm.addFiles("p1", "", listOf("a.txt"), emptyList())
        vm.exportZip("p1", "Default", null)
        assertEquals("Another copy is still running.", vm.uiState.notice)
        assertNull(transport.last("projects.files.list"))
        vm.cancel()
        transport.connected = false
        vm.exportZip("p1", "Default", null)
        assertTrue(vm.uiState.notice!!.startsWith("Your agents are starting"))
        assertNull(vm.uiState.job)
    }

    private fun listing(vararg files: Pair<String, Int>, next: Int? = null) = JSONObject().put("ok", true).put("projectId", "p1").put("type", "git_repo")
        .put("files", JSONArray(files.map { JSONObject().put("path", it.first).put("size", it.second).put("mtime", 1) }))
        .put("nextCursor", next ?: JSONObject.NULL)

    private fun chunk(path: String, offset: Long, data: ByteArray, eof: Boolean) = JSONObject().put("ok", true).put("projectId", "p1")
        .put("path", path).put("offset", offset).put("eof", eof).put("data", Base64.getEncoder().encodeToString(data))

    private fun unzip(): Map<String, ByteArray> {
        val out = LinkedHashMap<String, ByteArray>()
        ZipInputStream(ByteArrayInputStream(sinks.written.toByteArray())).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                out[entry.name] = zip.readBytes()
            }
        }
        return out
    }

    @Test
    fun `export zips every listed file across pages and chunks, then offers it to share`() {
        val vm = vm(null)
        val big = bytes(ImportRules.CHUNK_BYTES + 5)
        vm.exportZip("p1", "My App: v2", null)
        assertEquals("Zipping My App_ v2.zip", vm.uiState.job!!.title)
        assertEquals(0, transport.last("projects.files.list")!!.payload.getInt("cursor"))
        vm.handleFrame("projects.files.list", listing("README.md" to 4, next = 1))
        assertEquals(1, transport.last("projects.files.list")!!.payload.getInt("cursor"))
        vm.handleFrame("projects.files.list", listing("src/big.bin" to big.size, "gone.txt" to 3, "empty.txt" to 0))
        assertEquals(4, vm.uiState.job!!.total)

        val get = { transport.last("projects.files.get")!!.payload }
        assertEquals("README.md", get().getString("path"))
        assertEquals(ImportRules.CHUNK_BYTES, get().getInt("length"))
        vm.handleFrame("projects.files.get", chunk("README.md", 0, "# hi".toByteArray(), eof = true))
        assertEquals("src/big.bin", get().getString("path"))
        vm.handleFrame("projects.files.get", chunk("src/big.bin", 0, big.copyOf(ImportRules.CHUNK_BYTES), eof = false))
        assertEquals(ImportRules.CHUNK_BYTES.toLong(), get().getLong("offset"))
        vm.handleFrame("projects.files.get", chunk("src/big.bin", ImportRules.CHUNK_BYTES.toLong(), big.copyOfRange(ImportRules.CHUNK_BYTES, big.size), eof = true))
        // Deleted since the listing: left out, the export goes on.
        vm.handleFrame("projects.files.get", JSONObject().put("ok", false).put("reason", "NOT_FOUND").put("projectId", "p1").put("path", "gone.txt"))
        vm.handleFrame("projects.files.get", chunk("empty.txt", 0, ByteArray(0), eof = true))

        assertNull(vm.uiState.job)
        assertTrue(sinks.finished)
        val share = vm.uiState.shareReady!!
        assertEquals("My App_ v2.zip", share.name)
        assertEquals("application/zip", share.mime)
        val entries = unzip()
        assertEquals(listOf("README.md", "src/big.bin", "empty.txt"), entries.keys.toList())
        assertArrayEquals(big, entries["src/big.bin"])
        assertEquals(0, entries["empty.txt"]!!.size)
        vm.consumeShare(share.id)
        assertNull(vm.uiState.shareReady)
    }

    @Test
    fun `export to a picked document says where it went`() {
        val vm = vm(null)
        vm.exportZip("p1", "Default", "content://doc/9")
        assertEquals("content://doc/9", sinks.savedTo)
        vm.handleFrame("projects.files.list", listing("a.txt" to 1))
        vm.handleFrame("projects.files.get", chunk("a.txt", 0, "a".toByteArray(), eof = true))
        assertNull(vm.uiState.shareReady)
        assertEquals("Saved Default.zip (1 file)", vm.uiState.notice)
        assertEquals(setOf("a.txt"), unzip().keys)
    }

    @Test
    fun `cancelling or failing an export discards the zip`() {
        val vm = vm(null)
        vm.exportZip("p1", "Default", "content://doc/9")
        vm.handleFrame("projects.files.list", listing("a.txt" to 1, "b.txt" to 1))
        vm.cancel()
        assertTrue(sinks.aborted)
        assertFalse(sinks.finished)
        assertEquals("Export cancelled. Nothing was saved.", vm.uiState.notice)
        val sentBefore = transport.sent.size
        vm.handleFrame("projects.files.get", chunk("a.txt", 0, "a".toByteArray(), eof = true))
        assertEquals(sentBefore, transport.sent.size)

        vm.exportZip("p1", "Default", null)
        vm.handleFrame("projects.files.list", JSONObject().put("ok", false).put("reason", "PROJECT_NOT_FOUND").put("projectId", "p1"))
        assertEquals("The project no longer exists.", vm.uiState.notice)
        assertNull(vm.uiState.job)

        vm.exportZip("p1", "Default", null)
        vm.handleFrame("projects.files.list", listing())
        assertEquals("This project has no files to export.", vm.uiState.notice)
    }

    @Test
    fun `zip names are safe file names`() {
        assertEquals("my-app.zip", ProjectTransferViewModel.zipName(" my-app "))
        assertEquals("a_b_c.zip", ProjectTransferViewModel.zipName("a/b:c"))
        assertEquals("project.zip", ProjectTransferViewModel.zipName("  "))
    }
}
