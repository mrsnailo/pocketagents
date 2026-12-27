package com.pocketagents.ui.projects.detail

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CodeHighlighterTest {
    private fun spans(line: String, ext: String) = CodeHighlighter.highlightLine(line, ext).tokens.map { line.substring(it.start, it.end) to it.kind }

    @Test
    fun `keywords, strings and line comments are tagged`() {
        assertEquals(
            listOf("val" to CodeTokenKind.KEYWORD, "\"a // b\"" to CodeTokenKind.STRING, "// done" to CodeTokenKind.COMMENT),
            spans("val x = \"a // b\" // done", "kt"),
        )
    }

    @Test
    fun `hash comments only where the language has them`() {
        assertEquals(listOf("# note" to CodeTokenKind.COMMENT), spans("x = 1 # note", "py"))
        assertTrue(spans("#include <a.h>", "c").isEmpty())
        // No // comment in YAML: a URL stays plain.
        assertTrue(spans("url: http://example.com", "yaml").none { it.second == CodeTokenKind.COMMENT })
    }

    @Test
    fun `a block comment carries across lines`() {
        val lines = CodeHighlighter.highlight("a /* one\ntwo\nthree */ return", "ts")
        assertEquals(listOf(CodeToken(2, 8, CodeTokenKind.COMMENT)), lines[0])
        assertEquals(listOf(CodeToken(0, 3, CodeTokenKind.COMMENT)), lines[1])
        assertEquals(listOf(CodeToken(0, 8, CodeTokenKind.COMMENT), CodeToken(9, 15, CodeTokenKind.KEYWORD)), lines[2])
    }

    @Test
    fun `an unclosed string or escape does not run past the line`() {
        assertEquals(listOf("'abc\\" to CodeTokenKind.STRING), spans("'abc\\", "js"))
        assertEquals(listOf("\"a\\\"b\"" to CodeTokenKind.STRING), spans("\"a\\\"b\"", "js"))
    }
}
