package com.pocketagents.ui.markdown

import androidx.compose.ui.text.font.FontWeight
import org.junit.Assert.*
import org.junit.Test

class MarkdownPresentationTest {
    @Test fun `screenshot label renders bold rather than literal delimiters`() {
        val item = parseMarkdown("- **Target:** Are you working off a specific list?").single() as MarkdownBlock.ListItem
        val text = markdownAnnotatedString(item.content)
        assertEquals("Target: Are you working off a specific list?", text.text)
        assertTrue(text.spanStyles.any { it.item.fontWeight == FontWeight.Bold && it.start == 0 && it.end == 7 })
    }

    @Test fun `link annotations are only generated for permitted schemes`() {
        val safe = markdownAnnotatedString(listOf(MarkdownInline.Link(listOf(MarkdownInline.Text("Docs")), "https://example.com/docs")))
        assertEquals("Docs", safe.text)
        assertEquals(1, safe.getLinkAnnotations(0, safe.length).size)
        val unsafe = markdownAnnotatedString(listOf(MarkdownInline.Link(listOf(MarkdownInline.Text("Unsafe")), "javascript:alert(1)")))
        assertEquals("Unsafe", unsafe.text)
        assertTrue(unsafe.getLinkAnnotations(0, unsafe.length).isEmpty())
    }

    @Test fun `streaming retains unchanged completed blocks and their styled text`() {
        val initial = prepareMarkdown("A **finished** paragraph.\n\nPartial", null)
        val next = prepareMarkdown("A **finished** paragraph.\n\nPartial response grows", initial)
        assertSame(initial.blocks.first(), next.blocks.first())
        val content = (initial.blocks.first() as MarkdownBlock.Paragraph).content
        assertSame(initial.text[content], next.text[content])
        assertEquals("Partial response grows", next.text[(next.blocks.last() as MarkdownBlock.Paragraph).content]!!.text)
    }

    @Test fun `bare urls in answers become links without trailing punctuation`() {
        val doc = prepareMarkdown("See https://nodejs.org/en/blog/release/v24.11.0. Or [docs](https://nodejs.org/docs).", null)
        val text = doc.text.values.first()
        val links = text.getLinkAnnotations(0, text.length).map { (it.item as androidx.compose.ui.text.LinkAnnotation.Url).url }
        assertEquals(listOf("https://nodejs.org/en/blog/release/v24.11.0", "https://nodejs.org/docs"), links)
    }

    @Test fun `lines ending in two spaces keep every line`() {
        val blocks = parseMarkdown("AGENTS.md  \nNext.js (React) stack, pnpm package manager  \nPRs target the develop branch")
        val text = blocks.joinToString("|") { (it as MarkdownBlock.Paragraph).let { p -> markdownAnnotatedString(p.content).text } }
        assertTrue(text, text.contains("PRs target the develop branch"))
    }
}
