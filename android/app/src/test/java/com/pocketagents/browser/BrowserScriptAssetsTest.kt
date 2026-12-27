package com.pocketagents.browser

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * WebViewExecutor evaluates "$script($opts)", so the act and snapshot assets must be
 * bare function expressions. A self-invoking asset throws before the action runs.
 */
class BrowserScriptAssetsTest {
    private fun asset(name: String): String {
        val candidates = listOf("src/main/assets/browser/$name", "app/src/main/assets/browser/$name")
        val file = candidates.map(::File).first { it.exists() }
        return file.readText().trim()
    }

    @Test
    fun actScriptIsAFunctionExpressionNotAnInvocation() {
        val script = asset("pa-act.js")
        assertTrue(script.startsWith("(function"))
        assertTrue(script.endsWith("})"))
        assertFalse(script.contains("(OPTS)"))
    }

    @Test
    fun snapshotScriptIsAFunctionExpressionNotAnInvocation() {
        val script = asset("pa-snapshot.js")
        assertTrue(script.contains("(function"))
        assertTrue(script.endsWith("})"))
    }
}
