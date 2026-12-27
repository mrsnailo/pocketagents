package com.pocketagents.ui.projects.transfer

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ImportRulesTest {
    private val shared = listOf("../../shared/protocol/import-rules.json", "../shared/protocol/import-rules.json")
        .map(::File).first { it.isFile }.let { JSONObject(it.readText()) }

    @Test
    fun `rules match shared protocol import-rules json`() {
        val excludes = shared.getJSONArray("excludes")
        assertEquals((0 until excludes.length()).map(excludes::getString), ImportRules.EXCLUDES)
        assertEquals(shared.getInt("chunkBytes"), ImportRules.CHUNK_BYTES)
        assertEquals(shared.getLong("maxFileBytes"), ImportRules.MAX_FILE_BYTES)
        assertEquals(shared.getInt("maxFiles"), ImportRules.MAX_FILES)
        assertEquals(shared.getLong("defaultMaxTotalBytes"), ImportRules.MAX_TOTAL_BYTES)
        val cases = shared.getJSONArray("cases")
        assertTrue(cases.length() >= 20)
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            assertEquals(case.getString("path"), case.getBoolean("excluded"), ImportRules.isExcluded(case.getString("path")))
        }
    }

    @Test
    fun `unsafe paths are refused before anything is sent`() {
        listOf("", "/etc/passwd", "a/../b", "..", "a//b", "a\\b", "./a", "a/", "a\u0000b").forEach { assertFalse(it, ImportRules.isSafePath(it)) }
        listOf("a", "a/b.txt", "..a", "a..b/c", ".hidden").forEach { assertTrue(it, ImportRules.isSafePath(it)) }
    }

    @Test
    fun `a taken file name gets a number instead of replacing the file`() {
        assertEquals("a.txt", ImportRules.uniqueName("a.txt", setOf("b.txt")))
        assertEquals("a (2).txt", ImportRules.uniqueName("a.txt", setOf("A.TXT")))
        assertEquals("a (3).txt", ImportRules.uniqueName("a.txt", setOf("a.txt", "a (2).txt")))
        assertEquals("Makefile (2)", ImportRules.uniqueName("Makefile", setOf("Makefile")))
        assertEquals(".bashrc (2)", ImportRules.uniqueName(".bashrc", setOf(".bashrc")))
    }

    @Test
    fun `a taken project name gets a number`() {
        assertEquals("my-app", ImportRules.uniqueProjectName(" my-app ", listOf("Default")))
        assertEquals("my-app 2", ImportRules.uniqueProjectName("my-app", listOf("My-App")))
        assertEquals("my-app 3", ImportRules.uniqueProjectName("my-app", listOf("my-app", "my-app 2")))
        assertEquals("Imported folder", ImportRules.uniqueProjectName("  ", emptyList()))
    }

    @Test
    fun `a plan skips excluded, oversized and unsafe files and counts them`() {
        val plan = ImportPlan.of(
            listOf(
                SourceFile("src/b.kt", 10, "1"),
                SourceFile("a.md", 5, "2"),
                SourceFile(".env", 1, "3"),
                SourceFile("big.bin", ImportRules.MAX_FILE_BYTES + 1, "4"),
                SourceFile("exact.bin", ImportRules.MAX_FILE_BYTES, "5"),
                SourceFile("x/../y", 1, "6"),
                SourceFile("node_modules/huge.bin", ImportRules.MAX_FILE_BYTES + 1, "7"),
            ),
            alreadyExcluded = 2,
        )
        assertEquals(listOf("a.md", "exact.bin", "src/b.kt"), plan.files.map { it.rel })
        assertEquals(4, plan.excluded)
        assertEquals(1, plan.tooLarge)
        assertEquals(1, plan.unsafe)
        assertEquals(6, plan.skipped)
        assertNull(plan.refusal())
        assertEquals("4 excluded (.git, node_modules, .env and similar), 1 over 50 MB, 1 with a name that can't be used", plan.skipSummary())
    }

    @Test
    fun `a plan refuses nothing, too many files and too many bytes`() {
        assertEquals("There are no files to import.", ImportPlan.of(emptyList()).refusal())
        assertTrue(ImportPlan.of(listOf(SourceFile(".env", 1, "1"))).refusal()!!.startsWith("Nothing to import: every file was skipped"))
        val many = (0..ImportRules.MAX_FILES).map { SourceFile("f$it", 1, "$it") }
        assertTrue(ImportPlan.of(many).refusal()!!.startsWith("More than 20,000 files"))
        val heavy = (0..4).map { SourceFile("f$it", ImportRules.MAX_FILE_BYTES, "$it") }
        assertTrue(ImportPlan.of(heavy).refusal()!!.contains("200 MB"))
        assertNull(ImportPlan.of(heavy.take(4)).refusal())
    }

    @Test
    fun `sizes and counts read naturally`() {
        assertEquals("512 B", TransferFormat.size(512))
        assertEquals("2 KB", TransferFormat.size(2048))
        assertEquals("1.5 MB", TransferFormat.size(1572864))
        assertEquals("1 file", TransferFormat.files(1))
        assertEquals("1,200 files", TransferFormat.files(1200))
    }
}
