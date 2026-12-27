package com.pocketagents.ui.attach

import com.pocketagents.ui.FakeTransport
import com.pocketagents.ui.projects.transfer.ImportRules
import com.pocketagents.ui.projects.transfer.ImportSource
import com.pocketagents.ui.projects.transfer.ScannedFolder
import com.pocketagents.ui.projects.transfer.SourceFile
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.util.Base64

class AttachmentsViewModelTest {
    private val transport = FakeTransport()

    private class MemorySource(val content: Map<String, ByteArray>, val sizes: Map<String, Long> = emptyMap()) : ImportSource {
        var failOn: String? = null
        override fun scanFolder(treeUri: String, isExcluded: (String) -> Boolean, cancelled: () -> Boolean) = ScannedFolder("", emptyList(), 0)
        override fun describe(uris: List<String>) = uris.map { SourceFile(it.substringAfterLast('/'), sizes[it] ?: content.getValue(it).size.toLong(), it) }
        override fun open(ref: String): InputStream {
            if (ref == failOn) throw java.io.IOException("gone")
            return ByteArrayInputStream(content.getValue(ref))
        }
    }

    private val changed = mutableListOf<String>()

    private fun vm(source: ImportSource? = null, project: String = "p1", holdsFiles: Boolean = true) =
        AttachmentsViewModel.createForTest(transport, source).also {
            it.onFilesChanged = { id -> changed += id }
            it.connect()
            it.setProject(project, holdsFiles)
        }

    private fun putOk(vm: AttachmentsViewModel) {
        val frame = transport.last("projects.files.put")!!.payload
        vm.handleFrame("projects.files.put", JSONObject().put("ok", true).put("projectId", frame.getString("projectId")).put("path", frame.getString("path")).put("size", 1))
    }

    private fun listReply(project: String, vararg paths: String, next: Int? = null) = JSONObject().put("ok", true).put("projectId", project)
        .put("files", JSONArray().apply { paths.forEach { put(JSONObject().put("path", it).put("size", 7)) } })
        .put("nextCursor", next ?: JSONObject.NULL)

    @Test fun loadsTheProjectFileListAcrossPages() {
        val vm = vm()
        vm.loadFiles()
        assertTrue(vm.uiState.filesLoading)
        assertEquals(0, transport.last("projects.files.list")!!.payload.getInt("cursor"))
        vm.handleFrame("projects.files.list", listReply("p1", "src/b.kt", "../evil", next = 2))
        assertEquals(2, transport.last("projects.files.list")!!.payload.getInt("cursor"))
        vm.handleFrame("projects.files.list", listReply("p1", "README.md"))
        assertFalse(vm.uiState.filesLoading)
        assertEquals(listOf("README.md", "src/b.kt"), vm.uiState.files!!.map { it.path })
    }

    @Test fun aListForAnotherProjectIsIgnored() {
        val vm = vm()
        vm.loadFiles()
        vm.handleFrame("projects.files.list", listReply("other", "x.txt"))
        assertTrue(vm.uiState.filesLoading)
        assertNull(vm.uiState.files)
    }

    @Test fun projectFileIsAttachedByPathWithoutCopying() {
        val vm = vm()
        vm.loadFiles()
        vm.handleFrame("projects.files.list", listReply("p1", "src/b.kt"))
        vm.addProjectFile("src/b.kt")
        vm.addProjectFile("src/b.kt")
        vm.addProjectFile("../outside")
        val att = vm.uiState.attachments.single()
        assertEquals("b.kt", att.name)
        assertEquals(7L, att.sizeBytes)
        assertEquals(AttachSource.PROJECT, att.source)
        assertEquals(AttachStatus.READY, att.status)
        assertNull(transport.last("projects.files.put"))
        vm.remove(att.id)
        assertTrue(vm.uiState.attachments.isEmpty())
        assertNull("a project file is never deleted", transport.last("projects.files.delete"))
    }

    @Test fun atMostEightFiles() {
        val vm = vm()
        (1..9).forEach { vm.addProjectFile("f$it.txt") }
        assertEquals(8, vm.uiState.attachments.size)
        assertEquals(AttachFormat.TOO_MANY, vm.uiState.notice)
        vm.consumeNotice(vm.uiState.noticeId)
        assertNull(vm.uiState.notice)
    }

    @Test fun pickedFilesAreCopiedIntoTheAttachmentsFolder() {
        val big = ByteArray(ImportRules.CHUNK_BYTES + 5) { (it % 251).toByte() }
        val vm = vm(MemorySource(mapOf("content://d/shot.png" to big, "content://d/notes.txt" to "hi".toByteArray())))
        vm.addUploads(listOf("content://d/shot.png", "content://d/notes.txt"))
        assertEquals(2, vm.uiState.attachments.size)
        assertTrue(vm.uiState.copying)
        assertTrue(vm.uiState.ready.isEmpty())
        val shot = vm.uiState.attachments[0]
        assertTrue(Regex("\\.pocketagents/attachments/\\d{8}-\\d{6}/shot.png").matches(shot.path))
        assertEquals("content://d/shot.png", shot.previewUri)
        assertNull(vm.uiState.attachments[1].previewUri)

        val first = transport.last("projects.files.put")!!.payload
        assertEquals("p1", first.getString("projectId"))
        assertEquals(shot.path, first.getString("path"))
        assertEquals(0L, first.getLong("offset"))
        assertEquals(ImportRules.CHUNK_BYTES, Base64.getDecoder().decode(first.getString("data")).size)
        putOk(vm)
        val second = transport.last("projects.files.put")!!.payload
        assertEquals(ImportRules.CHUNK_BYTES.toLong(), second.getLong("offset"))
        assertArrayEquals(big.copyOfRange(ImportRules.CHUNK_BYTES, big.size), Base64.getDecoder().decode(second.getString("data")))
        putOk(vm)
        assertEquals(AttachStatus.READY, vm.uiState.attachments[0].status)
        assertEquals(big.size.toLong(), vm.uiState.attachments[0].sizeBytes)
        assertTrue(vm.uiState.copying)

        assertTrue(transport.last("projects.files.put")!!.payload.getString("path").endsWith("/notes.txt"))
        putOk(vm)
        assertFalse(vm.uiState.copying)
        assertEquals(2, vm.uiState.ready.size)
        assertEquals(listOf("p1", "p1"), changed)

        vm.clearSent()
        assertTrue(vm.uiState.attachments.isEmpty())
        assertNull("sent copies stay in the project", transport.last("projects.files.delete"))
    }

    @Test fun removingAnUploadDeletesItsCopy() {
        val vm = vm(MemorySource(mapOf("content://d/a.txt" to "a".toByteArray())))
        vm.addUploads(listOf("content://d/a.txt"))
        putOk(vm)
        val att = vm.uiState.attachments.single()
        vm.remove(att.id)
        val del = transport.last("projects.files.delete")!!.payload
        assertEquals(att.path, del.getString("path"))
        assertTrue(del.getBoolean("confirm"))
        assertTrue(vm.uiState.attachments.isEmpty())
    }

    @Test fun removingWhileCopyingStopsAndDeletesThePartialCopy() {
        val vm = vm(MemorySource(mapOf("content://d/a.bin" to ByteArray(ImportRules.CHUNK_BYTES * 2), "content://d/b.txt" to "b".toByteArray())))
        vm.addUploads(listOf("content://d/a.bin", "content://d/b.txt"))
        val a = vm.uiState.attachments[0]
        vm.remove(a.id)
        assertEquals(a.path, transport.last("projects.files.delete")!!.payload.getString("path"))
        assertTrue("the next file starts", transport.last("projects.files.put")!!.payload.getString("path").endsWith("/b.txt"))
        putOk(vm)
        assertEquals(listOf("b.txt"), vm.uiState.ready.map { it.name })
    }

    @Test fun aRefusedCopyFailsTheChipAndTheRestGoOn() {
        val vm = vm(MemorySource(mapOf("content://d/a.txt" to "a".toByteArray(), "content://d/b.txt" to "b".toByteArray())))
        vm.addUploads(listOf("content://d/a.txt", "content://d/b.txt"))
        val frame = transport.last("projects.files.put")!!.payload
        vm.handleFrame("projects.files.put", JSONObject().put("ok", false).put("projectId", "p1").put("path", frame.getString("path")).put("reason", "DISK_FULL"))
        val a = vm.uiState.attachments[0]
        assertEquals(AttachStatus.FAILED, a.status)
        assertEquals("Not enough free space", a.error)
        putOk(vm)
        assertEquals(listOf("b.txt"), vm.uiState.ready.map { it.name })
        vm.clearSent()
        assertTrue(vm.uiState.attachments.isEmpty())
    }

    @Test fun unreadableAndOversizedFiles() {
        val source = MemorySource(mapOf("content://d/a.txt" to "a".toByteArray(), "content://d/huge.bin" to ByteArray(1)),
            sizes = mapOf("content://d/huge.bin" to ImportRules.MAX_FILE_BYTES + 1))
        source.failOn = "content://d/a.txt"
        val vm = vm(source)
        vm.addUploads(listOf("content://d/a.txt", "content://d/huge.bin"))
        val only = vm.uiState.attachments.single()
        assertEquals(AttachStatus.FAILED, only.status)
        assertEquals("Could not be read", only.error)
        assertEquals("One file is larger than 50 MB and was left out.", vm.uiState.notice)
        assertNull(transport.last("projects.files.put"))
    }

    @Test fun sameNameTwiceInOneBatchGetsTwoPaths() {
        val vm = vm(MemorySource(mapOf("content://a/x.png" to "1".toByteArray(), "content://b/x.png" to "2".toByteArray())))
        vm.addUploads(listOf("content://a/x.png", "content://b/x.png"))
        assertEquals(2, vm.uiState.attachments.map { it.path }.toSet().size)
    }

    @Test fun aProjectWithoutAFolderCannotTakeFiles() {
        val vm = vm(MemorySource(mapOf("content://d/a.txt" to "a".toByteArray())), holdsFiles = false)
        vm.addUploads(listOf("content://d/a.txt"))
        assertTrue(vm.uiState.attachments.isEmpty())
        assertEquals(AttachmentsViewModel.NO_FOLDER, vm.uiState.notice)
        vm.loadFiles()
        assertNull(transport.last("projects.files.list"))
    }

    @Test fun switchingProjectDropsTheListAndUnsentCopies() {
        val vm = vm(MemorySource(mapOf("content://d/a.txt" to "a".toByteArray())))
        vm.addProjectFile("README.md")
        vm.addUploads(listOf("content://d/a.txt"))
        putOk(vm)
        val copy = vm.uiState.attachments[1].path
        vm.setProject("p2", true)
        assertTrue(vm.uiState.attachments.isEmpty())
        assertNull(vm.uiState.files)
        assertEquals("p2", vm.uiState.projectId)
        val del = transport.sent.filter { it.type == "projects.files.delete" }.single().payload
        assertEquals("p1", del.getString("projectId"))
        assertEquals(copy, del.getString("path"))
    }

    @Test fun filesPickedBeforeTheRuntimeIsUpAreCopiedOnceItIs() {
        transport.autoReady = false
        val vm = vm(MemorySource(mapOf("content://d/a.txt" to "a".toByteArray())))
        vm.addUploads(listOf("content://d/a.txt"))
        assertTrue(vm.uiState.attachments.isEmpty())
        assertEquals(AttachmentsViewModel.NOT_CONNECTED, vm.uiState.notice)
        transport.ready()
        assertEquals(AttachStatus.COPYING, vm.uiState.attachments.single().status)
        putOk(vm)
        assertEquals(1, vm.uiState.ready.size)
    }

    @Test fun aLostConnectionFailsWhatWasStillCopying() {
        val vm = vm(MemorySource(mapOf("content://d/a.bin" to ByteArray(ImportRules.CHUNK_BYTES * 2))))
        vm.addUploads(listOf("content://d/a.bin"))
        transport.disconnect()
        assertEquals(AttachStatus.FAILED, vm.uiState.attachments.single().status)
        assertFalse(vm.uiState.copying)
    }
}
