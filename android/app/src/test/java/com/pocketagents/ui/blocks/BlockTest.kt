package com.pocketagents.ui.blocks

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BlockTest {

    @Test
    fun codeBlockFactoryCreatesBlockCode() {
        val block = codeBlock("b1", "println(\"hi\")", "kotlin")
        assertEquals("b1", block.id)
        assertEquals("code", block.type)
        assertEquals("println(\"hi\")", block.code)
        assertEquals("kotlin", block.language)
        assertFalse(block.lineNumbers)
    }

    @Test
    fun codeBlockFactoryDefaultsLanguageToNull() {
        val block = codeBlock("b1", "code")
        assertNull(block.language)
    }

    @Test
    fun tableBlockFactoryCreatesBlockTable() {
        val block = tableBlock("t1", listOf("A", "B"), listOf(listOf("1", "2"), listOf("3", "4")))
        assertEquals("t1", block.id)
        assertEquals("table", block.type)
        assertEquals(listOf("A", "B"), block.headers)
        assertEquals(2, block.rows.size)
        assertEquals(listOf("1", "2"), block.rows[0])
        assertEquals(listOf("3", "4"), block.rows[1])
    }

    @Test
    fun mathBlockFactoryCreatesBlockMath() {
        val block = mathBlock("m1", "E = mc^2", true)
        assertEquals("m1", block.id)
        assertEquals("math", block.type)
        assertEquals("E = mc^2", block.latex)
        assertTrue(block.display)
    }

    @Test
    fun mathBlockFactoryDefaultsDisplayToTrue() {
        val block = mathBlock("m1", "x = 1")
        assertTrue(block.display)
    }

    @Test
    fun fileBlockFactoryCreatesBlockFileChip() {
        val block = fileBlock("f1", "report.pdf", 10240, "application/pdf", "https://example.com/report.pdf")
        assertEquals("f1", block.id)
        assertEquals("file", block.type)
        assertEquals("report.pdf", block.name)
        assertEquals(10240L, block.sizeBytes)
        assertEquals("application/pdf", block.mimeType)
        assertEquals("https://example.com/report.pdf", block.url)
    }

    @Test
    fun linkPreviewBlockFactoryCreatesBlockLinkPreview() {
        val block = linkPreviewBlock("l1", "https://example.com", "Example", "An example site", "https://example.com/img.png")
        assertEquals("l1", block.id)
        assertEquals("link", block.type)
        assertEquals("https://example.com", block.url)
        assertEquals("Example", block.title)
        assertEquals("An example site", block.description)
        assertEquals("https://example.com/img.png", block.imageUrl)
    }

    @Test
    fun artifactBlockFactoryCreatesBlockArtifactCard() {
        val block = artifactBlock("a1", "Generated Chart", "A bar chart", "chart", 1700000000L)
        assertEquals("a1", block.id)
        assertEquals("artifact", block.type)
        assertEquals("Generated Chart", block.title)
        assertEquals("A bar chart", block.description)
        assertEquals("chart", block.artifactType)
        assertEquals(1700000000L, block.createdAt)
    }
}
