package com.pocketagents.ui.attach

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AttachFormatTest {
    private val files = listOf("README.md", "src/app.log", "src/Login.kt", "docs/login-flow.md", "a/log1", "b/log2", "c/log3", "d/log4").map { ProjectFileRef(it, 10) }

    @Test fun mentionIsTheTrailingAtWord() {
        assertEquals("", AttachFormat.mentionQuery("@"))
        assertEquals("log", AttachFormat.mentionQuery("look at @log"))
        assertEquals("src/app.l", AttachFormat.mentionQuery("see\n@src/app.l"))
        assertNull(AttachFormat.mentionQuery("mail me@example.com"))
        assertNull(AttachFormat.mentionQuery("@log and more"))
        assertNull(AttachFormat.mentionQuery("no mention"))
    }

    @Test fun stripMentionKeepsTheRestOfTheDraft() {
        assertEquals("look at ", AttachFormat.stripMention("look at @log"))
        assertEquals("", AttachFormat.stripMention("@"))
        assertEquals("mail me@example.com", AttachFormat.stripMention("mail me@example.com"))
    }

    @Test fun suggestionsMatchTheFileNameAndStopAtFive() {
        assertEquals(listOf("src/Login.kt", "docs/login-flow.md"), AttachFormat.suggestions(files, "LOGIN").map { it.path })
        assertEquals(AttachFormat.MAX_SUGGESTIONS, AttachFormat.suggestions(files, "log").size)
        assertEquals(5, AttachFormat.suggestions(files, "").size)
        assertTrue(AttachFormat.suggestions(files, "nothing").isEmpty())
    }

    @Test fun safeNameIsOnePathSegment() {
        assertEquals("a_b_c.png", AttachFormat.safeName("a/b\\c.png"))
        assertEquals("file", AttachFormat.safeName(".."))
        assertEquals("file", AttachFormat.safeName("  "))
        assertEquals("file", AttachFormat.safeName(".git"))
        assertEquals("IMG 01.jpg", AttachFormat.safeName(" IMG 01.jpg "))
    }

    @Test fun uploadFolderIsPerBatch() {
        assertTrue(Regex("\\.pocketagents/attachments/\\d{8}-\\d{6}").matches(AttachFormat.uploadDir(1_700_000_000_000, 1)))
        assertTrue(AttachFormat.uploadDir(1_700_000_000_000, 3).endsWith("-3"))
    }

    @Test fun chipLineSaysWhereTheFileIs() {
        val project = ComposerAttachment("1", "a.kt", "src/a.kt", 2048, AttachKind.CODE, AttachSource.PROJECT)
        assertEquals("2 KB · project file", AttachFormat.chipLine(project))
        val upload = project.copy(source = AttachSource.UPLOAD)
        assertEquals("2 KB", AttachFormat.chipLine(upload))
        assertEquals("Copying…", AttachFormat.chipLine(upload.copy(status = AttachStatus.COPYING)))
        assertEquals("Larger than 50 MB", AttachFormat.chipLine(upload.copy(status = AttachStatus.FAILED, error = "Larger than 50 MB")))
    }

    @Test fun kindFollowsTheExtension() {
        assertEquals(AttachKind.IMAGE, AttachFormat.kindOf("shot.PNG"))
        assertEquals(AttachKind.CODE, AttachFormat.kindOf("Main.kt"))
        assertEquals(AttachKind.FILE, AttachFormat.kindOf("report.pdf"))
    }

    @Test fun sendPayloadCarriesPathAndSource() {
        val payload = AttachFormat.sendPayload(listOf(
            ComposerAttachment("1", "a.kt", "src/a.kt", 1, AttachKind.CODE, AttachSource.PROJECT),
            ComposerAttachment("2", "p.png", "attachments/x/p.png", 1, AttachKind.IMAGE, AttachSource.UPLOAD, previewUri = "content://p"),
        ))
        assertEquals("""[{"path":"src/a.kt","source":"project"},{"path":"attachments/x/p.png","source":"upload"}]""", payload.toString())
    }

    @Test fun fileBlocksReadStoredUserMessage() {
        val json = """[{"type":"file","id":"f1","name":"a.kt","path":"src/a.kt","sizeBytes":120,"source":"project"},
            {"type":"browser","taskId":"t"},{"type":"file","path":"attachments/x/p.png","sizeBytes":9,"source":"upload"},{"type":"file"}]"""
        val blocks = AttachFormat.fileBlocks(json)
        assertEquals(listOf("a.kt", "p.png"), blocks.map { it.name })
        assertEquals("f1", blocks[0].id)
        assertEquals(120L, blocks[0].sizeBytes)
        assertEquals("upload", blocks[1].source)
        assertTrue(AttachFormat.fileBlocks("[]").isEmpty())
        assertTrue(AttachFormat.fileBlocks("not json \"file\"").isEmpty())
    }

    @Test fun sharePayloadFromIntentParts() {
        assertNull(ShareFormat.payload("  ", null, emptyList(), null))
        val link = ShareFormat.payload(" https://example.com/a?b=1 ", "Example", emptyList(), "Chrome")!!
        assertTrue(link.isLink)
        assertEquals("https://example.com/a?b=1", link.text)
        assertEquals("From Chrome", ShareFormat.fromLine(link))
        val text = ShareFormat.payload("see https://example.com now", null, emptyList(), "")!!
        assertFalse(text.isLink)
        assertEquals("From another app", ShareFormat.fromLine(text))
        val files = ShareFormat.payload(null, null, listOf("content://a/1", "file:///etc/passwd", "content://a/1", "content://a/2"), null)!!
        assertEquals(listOf("content://a/1", "content://a/2"), files.uris)
        assertFalse(files.isLink)
        assertTrue(ShareFormat.note(files, "wt-demo").endsWith("The files are copied into wt-demo."))
        assertFalse(ShareFormat.note(text, "wt-demo").contains("copied"))
        assertEquals(AttachFormat.MAX_ATTACHMENTS, ShareFormat.payload(null, null, (1..20).map { "content://a/$it" }, null)!!.uris.size)
    }
}
