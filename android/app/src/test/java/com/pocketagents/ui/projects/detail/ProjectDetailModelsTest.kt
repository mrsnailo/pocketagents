package com.pocketagents.ui.projects.detail

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId

class ProjectDetailModelsTest {
    private fun f(path: String, size: Long = 10) = ProjectFile(path, size, 0)
    private val files = listOf(f("README.md"), f("src/main.kt"), f("src/util/Strings.kt"), f("src/util/io/Read.kt"), f("docs/guide.md"), f("b.txt"), f("A.txt"))

    @Test
    fun `a folder lists folders first then files, both by name`() {
        val root = ProjectFilesLogic.listFolder(files, "")
        assertEquals(listOf("docs", "src"), root.folders.map { it.name })
        assertEquals(listOf(1, 2), root.folders.map { it.items })
        assertEquals(listOf("A.txt", "b.txt", "README.md"), root.files.map { it.name })
        val src = ProjectFilesLogic.listFolder(files, "src")
        assertEquals(listOf(FolderEntry("util", "src/util", 2)), src.folders)
        assertEquals(listOf("src/main.kt"), src.files.map { it.path })
    }

    @Test
    fun `search matches the file name only, case-insensitive`() {
        assertEquals(listOf("src/util/io/Read.kt", "README.md"), ProjectFilesLogic.search(files, "READ").map { it.path })
        assertTrue(ProjectFilesLogic.search(files, "util").isEmpty())
        assertTrue(ProjectFilesLogic.search(files, "  ").isEmpty())
    }

    @Test
    fun `crumbs and parent walk the folder path`() {
        assertEquals(listOf("Site" to "", "src" to "src", "util" to "src/util"), ProjectFilesLogic.crumbs("Site", "src/util"))
        assertEquals(listOf("Site" to ""), ProjectFilesLogic.crumbs("Site", ""))
        assertEquals("src", ProjectFilesLogic.parentDir("src/util"))
        assertEquals("", ProjectFilesLogic.parentDir("src"))
    }

    @Test
    fun `kind comes from the name, or stays open for unknown extensions`() {
        assertEquals(FileKind.IMAGE, ProjectFilesLogic.kindByName("a/Photo.PNG"))
        assertEquals(FileKind.MARKDOWN, ProjectFilesLogic.kindByName("README.md"))
        assertEquals(FileKind.CODE, ProjectFilesLogic.kindByName("src/App.tsx"))
        assertEquals(FileKind.TEXT, ProjectFilesLogic.kindByName(".gitignore"))
        assertEquals(FileKind.BINARY, ProjectFilesLogic.kindByName("out.zip"))
        assertNull(ProjectFilesLogic.kindByName("data.xyz"))
        assertTrue(ProjectFilesLogic.looksBinary(byteArrayOf(1, 0, 2)))
        assertFalse(ProjectFilesLogic.looksBinary("plain".toByteArray()))
        assertEquals("image/png", ProjectFilesLogic.mimeType("a.png"))
        assertEquals("text/plain", ProjectFilesLogic.mimeType("a.kt"))
        assertEquals("application/octet-stream", ProjectFilesLogic.mimeType("a.xyz"))
    }

    @Test
    fun `sizes and dates read plainly`() {
        assertEquals("512 B", ProjectDetailFormat.size(512))
        assertEquals("2 KB", ProjectDetailFormat.size(2048))
        assertEquals("1.5 MB", ProjectDetailFormat.size(1572864))
        val zone = ZoneId.of("UTC")
        val now = 1_794_571_200_000L // 2026-11-13T12:00Z
        assertEquals("Today, 09:30", ProjectDetailFormat.date(now - 9_000_000, now, zone))
        assertEquals("Yesterday", ProjectDetailFormat.date(now - 86_400_000, now, zone))
        assertEquals("Nov 5", ProjectDetailFormat.date(now - 8 * 86_400_000L, now, zone))
        assertEquals("No date", ProjectDetailFormat.date(0, now, zone))
        assertEquals("1 file", ProjectDetailFormat.plural(1, "file"))
        assertEquals("2 matches", ProjectDetailFormat.plural(2, "match", "matches"))
    }

    @Test
    fun `deleting a chat names what is lost`() {
        val plain = ChatLoss("s1", "Hi", 4, archived = false, busy = false, work = null)
        assertEquals("Removes 4 messages. This cannot be undone.", ProjectDetailFormat.chatLoss(plain))
        val risky = plain.copy(work = ChatBranch("pa/dev/s1-fix", ahead = 2, dirty = 1, live = true))
        assertEquals(
            "Removes 4 messages, the branch pa/dev/s1-fix and its worktree. 2 commits not merged and 1 uncommitted file are lost. This cannot be undone.",
            ProjectDetailFormat.chatLoss(risky),
        )
        val one = plain.copy(messages = 1, work = ChatBranch("pa/dev/s1", ahead = 1, dirty = 0, live = false))
        assertEquals("Removes 1 message, the branch pa/dev/s1. 1 commit not merged is lost. This cannot be undone.", ProjectDetailFormat.chatLoss(one))
        assertTrue(ProjectDetailFormat.chatLoss(plain.copy(busy = true)).startsWith("This chat is working right now"))
    }

    @Test
    fun `a delete preview parses totals and keeps busy chats out`() {
        val payload = JSONObject().put("ok", true).put("projectId", "p1").put("sessions", JSONArray()
            .put(JSONObject().put("sessionId", "a").put("title", "A").put("messages", 3).put("archived", true).put("busy", false)
                .put("work", JSONObject().put("branch", "pa/x/a").put("ahead", 2).put("dirty", 0).put("live", false)))
            .put(JSONObject().put("sessionId", "b").put("title", "B").put("messages", 5).put("busy", true).put("work", JSONObject.NULL)))
            .put("totals", JSONObject().put("sessions", 2).put("messages", 8).put("branches", 1).put("commits", 2).put("uncommitted", 0).put("busy", 1))
        val preview = ProjectDetailParsing.deletePreview(payload)
        assertEquals(listOf("a"), preview.deletable.map { it.sessionId })
        assertEquals(2, preview.commits)
        assertNull(preview.chats[1].work)
        assertEquals(
            "1 chat, 3 messages. 1 branch is deleted too. 2 commits not merged are lost. Includes 1 archived. 1 chat working right now is kept.",
            ProjectDetailFormat.bulkLoss(preview),
        )
    }

    @Test
    fun `chats parse with and without a title`() {
        val chat = ProjectDetailParsing.chat(JSONObject().put("id", "s").put("agentId", "dev").put("title", JSONObject.NULL).put("messageCount", 2).put("lastMessageAt", 5), false)!!
        assertEquals("Untitled chat", chat.displayTitle())
        assertEquals(2, chat.messageCount)
        assertFalse(chat.archived)
        assertTrue(ProjectDetailParsing.chat(JSONObject().put("id", "s").put("archivedAt", 9), false)!!.archived)
        assertNull(ProjectDetailParsing.chat(JSONObject(), false))
    }

    @Test
    fun `refusals read as sentences`() {
        assertEquals("This project keeps notes only and does not hold files.", ProjectDetailFormat.failure("PROJECT_TYPE_RESTRICTED", null))
        assertEquals("Disk full", ProjectDetailFormat.failure("IO", "disk full"))
        assertEquals("That did not work. Try again.", ProjectDetailFormat.failure("", ""))
    }
}
