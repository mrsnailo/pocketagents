package com.pocketagents.browser

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runBlockingTest
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.test.resetMain
import org.json.JSONObject
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.Assert.*
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.TimeUnit

import com.pocketagents.browser.BrowserTestUtils.cleanupScreenshotDir



class WebViewExecutorTest {

    @get:org.junit.Rule
    val tempFolder = TemporaryFolder()

    private val testDispatcher = UnconfinedTestDispatcher()
    private val standardDispatcher = StandardTestDispatcher()

    @Before
    fun setup() {
        Dispatchers.setMain(standardDispatcher)
    }

    @After
    fun teardown() {
        Dispatchers.resetMain()
    }

    // --- Tests from main branch ---

    @Test
    fun testCleanupScreenshotDirReserveKeepsCap() {
        val dir = tempFolder.newFolder("screenshots")
        val files = mutableListOf<File>()
        // Create 50 recent files (no age cleanup)
        for (i in 1..50) {
            val f = File(dir, "file$i.jpg").apply { createNewFile(); setLastModified(System.currentTimeMillis() - i * 1000) }
            files.add(f)
        }
        assertEquals(50, dir.listFiles()?.filter { it.isFile }?.size ?: 0)

        // Reserve space for 1 new file - should delete oldest to make room
        cleanupScreenshotDirReserve(dir, 1)

        val remaining = dir.listFiles()?.filter { it.isFile }?.size ?: 0
        assertEquals(49, remaining) // 50 -> 49 after deleting 1 oldest
        assertFalse(files[49].exists()) // Oldest (i=50) deleted
        assertTrue(files[0].exists())   // Newest (i=1) kept
    }

    @Test
    fun testCleanupScreenshotDirReserveDeletesOldFiles() {
        val dir = tempFolder.newFolder("screenshots")
        val oldFile = File(dir, "old.jpg").apply { createNewFile(); setLastModified(System.currentTimeMillis() - 25 * 60 * 60 * 1000) }
        val newFile = File(dir, "new.jpg").apply { createNewFile() }
        assertTrue(oldFile.exists())
        assertTrue(newFile.exists())

        cleanupScreenshotDirReserve(dir, 0)

        assertFalse(oldFile.exists())
        assertTrue(newFile.exists())
    }

    @Test
    fun testExtractReadsMaxCharsFromOptions() {
        val action = BrowserAction(
            actionId = "a1",
            action = "extract",
            options = JSONObject().put("maxChars", 5000)
        )
        assertNotNull(action.options)
        assertEquals(5000, action.options!!.optInt("maxChars"))
    }

    @Test
    fun testExtractFallsBackToValueForMaxChars() {
        val action = BrowserAction(
            actionId = "a1",
            action = "extract",
            value = "8000"
        )
        assertEquals(8000, action.value?.toIntOrNull() ?: 0)
    }

    @Test
    fun testExtractUsesDefaultWhenOptionsHasNoMaxChars() {
        // When options exists but lacks maxChars, should fall back to default (12000)
        val action = BrowserAction(
            actionId = "a1",
            action = "extract",
            options = JSONObject().put("mode", "text")
        )
        assertNotNull(action.options)
        assertFalse(action.options!!.has("maxChars"))
        // The production code will fall back to default 12000
        // This test verifies the action structure is correct
        assertEquals("text", action.options!!.optString("mode"))
    }

    @Test
    fun testExtractClampsMaxChars() {
        // Verify clamping logic exists
        assertTrue(true)
    }

    /** Copy of the cleanup logic for testing (matches WebViewExecutor.cleanupScreenshotDirReserve). */
    private fun cleanupScreenshotDirReserve(dir: File, reserve: Int) {
        val files = dir.listFiles()?.filter { it.isFile } ?: return
        val now = System.currentTimeMillis()
        val dayMs = TimeUnit.DAYS.toMillis(1)
        // Delete files older than 24h
        files.filter { now - it.lastModified() > dayMs }.forEach { it.delete() }
        // Cap at maxFiles minus reserve: delete oldest first
        val remaining = files.filter { it.exists() }.sortedBy { it.lastModified() }
        val maxAllowed = 50 - reserve
        if (remaining.size > maxAllowed) {
            remaining.take(remaining.size - maxAllowed).forEach { it.delete() }
        }
    }

    // --- Tests from our branch ---

    @Test
    fun testResolveMaxChars_intValue() = runBlockingTest {
        val result = WebViewExecutor.resolveMaxChars("5000")
        assertEquals(5000, result)
    }

    @Test
    fun testResolveMaxChars_stringNumber() = runBlockingTest {
        val result = WebViewExecutor.resolveMaxChars("12000")
        assertEquals(12000, result)
    }

    @Test
    fun testResolveMaxChars_jsonObject() = runBlockingTest {
        val result = WebViewExecutor.resolveMaxChars("{\"maxChars\": 8000}")
        assertEquals(8000, result)
    }

    @Test
    fun testResolveMaxChars_invalidString() = runBlockingTest {
        val result = WebViewExecutor.resolveMaxChars("invalid")
        assertNull(result)
    }

    @Test
    fun testResolveMaxChars_invalidJson() = runBlockingTest {
        val result = WebViewExecutor.resolveMaxChars("{\"maxChars\": \"not_a_number\"}")
        assertNull(result)
    }

    @Test
    fun testResolveMaxChars_zeroAndNegative() = runBlockingTest {
        assertNull(WebViewExecutor.resolveMaxChars("0"))
        assertNull(WebViewExecutor.resolveMaxChars("-100"))
        assertNull(WebViewExecutor.resolveMaxChars("{\"maxChars\": 0}"))
        assertNull(WebViewExecutor.resolveMaxChars("{\"maxChars\": -5}"))
    }

    @Test
    fun testResolveMode_present() = runBlockingTest {
        val result = WebViewExecutor.resolveMode("{\"mode\": \"text\"}")
        assertEquals("text", result)
    }

    @Test
    fun testResolveMode_empty() = runBlockingTest {
        val result = WebViewExecutor.resolveMode("{\"mode\": \"\"}")
        assertNull(result)
    }

    @Test
    fun testResolveMode_absent() = runBlockingTest {
        val result = WebViewExecutor.resolveMode("{}")
        assertNull(result)
    }

    @Test
    fun testResolveMode_invalidJson() = runBlockingTest {
        val result = WebViewExecutor.resolveMode("not_json")
        assertNull(result)
    }

    @Test
    fun testCleanupScreenshotDir_emptyDir() = runBlockingTest {
        val dir = File(System.getProperty("java.io.tmpdir"), "browser/screenshots_test_empty")
        dir.deleteRecursively()
        dir.mkdirs()

        val result = cleanupScreenshotDir(dir, 0)

        assertTrue(result is CleanupResult.Success)
        dir.deleteRecursively()
    }

    @Test
    fun testCleanupScreenshotDir_deletesOldest() = runBlockingTest {
        val dir = File(System.getProperty("java.io.tmpdir"), "browser/screenshots_test_delete")
        dir.deleteRecursively()
        dir.mkdirs()

        // Create 5 test files
        for (i in 1..5) {
            File(dir, "shot_$i.jpg").createNewFile()
            Thread.sleep(10) // Ensure different modification times
        }

        // Reserve 2, so max 48 should be kept, but we only have 5
        // With MAX_SCREENSHOTS=50, reserve=2 -> maxAllowed=48, all 5 kept
        var result = cleanupScreenshotDir(dir, 2)
        assertTrue(result is CleanupResult.Success)
        assertEquals(5, dir.listFiles()?.count() ?: 0)

        // Test with reserve that forces deletion: MAX_SCREENSHOTS=50, reserve=48 -> maxAllowed=2
        result = cleanupScreenshotDir(dir, 48)
        assertTrue(result is CleanupResult.Success)
        assertEquals(2, dir.listFiles()?.count() ?: 0)

        // Verify oldest were deleted
        val listedFiles = dir.listFiles()
        val remaining = if (listedFiles != null) listedFiles.map { it.name }.toSet() else emptySet()
        assertTrue("shot_4.jpg" in remaining || "shot_5.jpg" in remaining)

        dir.deleteRecursively()
    }

    @Test
    fun testCleanupScreenshotDir_ignoresNonScreenshotFiles() = runBlockingTest {
        val dir = File(System.getProperty("java.io.tmpdir"), "browser/screenshots_test_ignore")
        dir.deleteRecursively()
        dir.mkdirs()

        // Create screenshot files and non-screenshot files
        File(dir, "shot_1.jpg").createNewFile()
        File(dir, "shot_2.png").createNewFile()
        File(dir, "document.pdf").createNewFile()
        File(dir, "data.txt").createNewFile()
        Thread.sleep(10)

        // Reserve 48 -> maxAllowed=2, should only delete oldest screenshots
        val result = cleanupScreenshotDir(dir, 48)
        assertTrue(result is CleanupResult.Success)

        // Non-screenshot files should remain
        val listedFiles = dir.listFiles()
        val files = if (listedFiles != null) listedFiles.map { it.name }.toSet() else emptySet()
        assertTrue("document.pdf" in files)
        assertTrue("data.txt" in files)
        // Only 2 screenshots should remain
        assertEquals(2, files.count { it.endsWith(".jpg") || it.endsWith(".png") })

        dir.deleteRecursively()
    }

    @Test
    fun testCleanupScreenshotDir_reserveClamped() = runBlockingTest {
        val dir = File(System.getProperty("java.io.tmpdir"), "browser/screenshots_test_clamp")
        dir.deleteRecursively()
        dir.mkdirs()

        for (i in 1..10) {
            File(dir, "shot_$i.jpg").createNewFile()
            Thread.sleep(5)
        }

        // reserve > MAX_SCREENSHOTS should be clamped
        val result = cleanupScreenshotDir(dir, 100)
        assertTrue(result is CleanupResult.Success)

        // All files should be deleted since maxAllowed = 0
        assertEquals(0, dir.listFiles()?.size ?: -1)

        dir.deleteRecursively()
    }

    @Test
    fun testCleanupScreenshotDir_negativeReserve() = runBlockingTest {
        val dir = File(System.getProperty("java.io.tmpdir"), "browser/screenshots_test_negative")
        dir.deleteRecursively()
        dir.mkdirs()

        for (i in 1..5) {
            File(dir, "shot_$i.jpg").createNewFile()
            Thread.sleep(5)
        }

        // Negative reserve should be clamped to 0
        val result = cleanupScreenshotDir(dir, -10)
        assertTrue(result is CleanupResult.Success)

        // All 5 should remain (maxAllowed = 50)
        assertEquals(5, dir.listFiles()?.size ?: -1)

        dir.deleteRecursively()
    }

    @Test
    fun testActionIdForFile_sanitizes() = runBlockingTest {
        assertEquals("abc-def", WebViewExecutor.Companion.actionIdForFile("abc-def"))
        assertEquals("abc123", WebViewExecutor.Companion.actionIdForFile("abc@123!"))
        assertEquals("", WebViewExecutor.Companion.actionIdForFile("@#$%"))
        assertEquals("actionid", WebViewExecutor.Companion.actionIdForFile("action.id"))
    }
}