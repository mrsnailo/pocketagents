package com.pocketagents.browser

import java.io.File
import kotlin.math.max

/**
 * Utility functions for browser testing.
 */
object BrowserTestUtils {
    private const val MAX_SCREENSHOTS = 50
    private val SCREENSHOT_EXTENSIONS = setOf("jpg", "jpeg", "png")

    /**
     * Cleans up the screenshot directory, keeping at most [MAX_SCREENSHOTS - reserve] files.
     * Only deletes files with recognized screenshot extensions.
     *
     * @param dir The screenshot directory to clean up.
     * @param reserve Number of slots to reserve (e.g. for imminent new screenshots).
     *                Must be >= 0. Values > [MAX_SCREENSHOTS] are clamped to [MAX_SCREENSHOTS].
     * @return Result indicating if cleanup happened and any error.
     */
    fun cleanupScreenshotDir(dir: File, reserve: Int = 0): CleanupResult {
        if (!dir.exists()) return CleanupResult.Success
        val files = dir.listFiles()?.filter { it.isFile }?.filter { file ->
            val ext = file.extension?.lowercase() ?: ""
            ext in SCREENSHOT_EXTENSIONS
        }?.sortedBy { it.lastModified() } ?: return CleanupResult.Success

        val reserveClamped = reserve.coerceAtLeast(0).coerceAtMost(MAX_SCREENSHOTS)
        val maxAllowed = (MAX_SCREENSHOTS - reserveClamped).coerceAtLeast(0)
        val toDelete = files.take(max(0, files.size - maxAllowed))

        var hadError = false
        for (file in toDelete) {
            if (!file.delete()) hadError = true
        }
        return if (hadError) CleanupResult.Failure("PARTIAL_DELETE") else CleanupResult.Success
    }

    /**
     * Deletes screenshots older than 24h and caps the directory at [maxFiles] (reserves space for new files).
     */
    fun cleanupScreenshotDirReserve(dir: File, reserve: Int) {
        val files = dir.listFiles()?.filter { it.isFile }?.filter { file ->
            val ext = file.extension?.lowercase() ?: ""
            ext in SCREENSHOT_EXTENSIONS
        } ?: return
        val now = System.currentTimeMillis()
        val dayMs = 24 * 60 * 60 * 1000L
        // Delete files older than 24h
        files.filter { now - it.lastModified() > dayMs }.forEach { it.delete() }
        // Cap at maxFiles minus reserve: delete oldest first
        val remaining = files.filter { it.exists() }.sortedBy { it.lastModified() }
        val maxAllowed = (MAX_SCREENSHOTS - reserve).coerceAtLeast(0)
        if (remaining.size > maxAllowed) {
            remaining.take(remaining.size - maxAllowed).forEach { it.delete() }
        }
    }
}