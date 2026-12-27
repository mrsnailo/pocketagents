package com.pocketagents.browser

public sealed class ScreenshotResult {
    data class Success(
        val path: String,
        val width: Int,
        val height: Int,
    ) : ScreenshotResult()
    data class Failure(val error: String) : ScreenshotResult()
}

public sealed class CleanupResult {
    object Success : CleanupResult()
    data class Failure(val errorMessage: String) : CleanupResult()
}