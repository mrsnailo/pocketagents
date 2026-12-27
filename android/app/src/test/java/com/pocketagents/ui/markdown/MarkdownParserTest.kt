package com.pocketagents.ui.markdown

import org.junit.Assert.*
import org.junit.Test

class MarkdownParserTest {
    private fun text(inlines: List<MarkdownInline>): String = inlines.joinToString("") {
        when (it) {
            is MarkdownInline.Text -> it.text
            is MarkdownInline.Strong -> text(it.content)
            is MarkdownInline.Emphasis -> text(it.content)
            is MarkdownInline.Strike -> text(it.content)
            is MarkdownInline.Code -> it.code
            is MarkdownInline.Link -> text(it.label)
        }
    }

    private fun paragraph(source: String): List<MarkdownInline> =
        (parseMarkdown(source).single() as MarkdownBlock.Paragraph).content

    @Test
    fun `screenshot target goal context constraints list labels are bold instead of raw markdown`() {
        val blocks = parseMarkdown("""
            - **Target:** Independent shops
            - **Goal:** Draft outreach
            - **Context:** Local research
            - **Constraints:** Ask before sending
        """.trimIndent())
        assertEquals(4, blocks.size)
        val labels = listOf("Target:", "Goal:", "Context:", "Constraints:")
        blocks.forEachIndexed { index, block ->
            val item = block as MarkdownBlock.ListItem
            assertEquals("-", item.marker)
            assertEquals(listOf(MarkdownInline.Text(labels[index])), (item.content.first() as MarkdownInline.Strong).content)
        }
        assertEquals("Target: Independent shops", text((blocks.first() as MarkdownBlock.ListItem).content))
    }

    @Test
    fun `nested ordered and unordered lists retain source markers and continuation lines`() {
        val items = parseMarkdown("1. **Target:** Shops\n   Continue here.\n   - *Nested* item\n     More context\n2. Done")
            .map { it as MarkdownBlock.ListItem }
        assertEquals(listOf("1.", "-", "2."), items.map { it.marker })
        assertEquals(listOf(0, 3, 0), items.map { it.indent })
        assertEquals("Target: Shops\nContinue here.", text(items[0].content))
        assertEquals("Nested item\nMore context", text(items[1].content))
    }

    @Test
    fun `headings have levels without changing inline semantics and rules stand alone`() {
        val source = (1..6).joinToString("\n") { "${"#".repeat(it)} **Title** ##" } + "\n\n---\n\n#literal"
        val blocks = parseMarkdown(source)
        assertEquals((1..6).toList(), blocks.take(6).map { (it as MarkdownBlock.Heading).level })
        assertTrue((blocks[0] as MarkdownBlock.Heading).content.single() is MarkdownInline.Strong)
        assertEquals(MarkdownBlock.Rule, blocks[6])
        assertEquals("#literal", text((blocks[7] as MarkdownBlock.Paragraph).content))
    }

    @Test
    fun `quoted lists parse recursively and nested quote depth remains bounded`() {
        val quote = parseMarkdown("> - **Target:** Shops\n>   More\n>\n> > A nested quote").single() as MarkdownBlock.Quote
        assertEquals("Target: Shops\nMore", text((quote.blocks.first() as MarkdownBlock.ListItem).content))
        assertTrue(quote.blocks[1] is MarkdownBlock.Quote)
        var blocks = parseMarkdown("> ".repeat(5000) + "body")
        var depth = 0
        while (blocks.single() is MarkdownBlock.Quote) {
            depth++; blocks = (blocks.single() as MarkdownBlock.Quote).blocks
        }
        assertEquals(8, depth)
        assertTrue(text((blocks.single() as MarkdownBlock.Paragraph).content).endsWith("body"))
    }

    @Test
    fun `fenced code keeps indentation blank lines and literal markdown`() {
        val code = parseMarkdown("```kotlin\n  val x = \"**literal**\"\n\n    next()\n````").single() as MarkdownBlock.Code
        assertEquals("kotlin", code.language)
        assertEquals("  val x = \"**literal**\"\n\n    next()", code.code)
        val tilde = parseMarkdown("~~~sql\nselect '*'\n~~~").single() as MarkdownBlock.Code
        assertEquals("sql", tilde.language)
        assertEquals("select '*'", tilde.code)
    }

    @Test
    fun `unfinished streaming fences render their accumulated code without discarding text`() {
        val code = parseMarkdown("```typescript\n  const draft = **pending\n").single() as MarkdownBlock.Code
        assertEquals("typescript", code.language)
        assertEquals("  const draft = **pending\n", code.code)
        assertEquals(MarkdownBlock.Code(null, ""), parseMarkdown("```").single())
    }

    @Test
    fun `nested emphasis strike and inline code are recursive and code protects asterisks`() {
        val inlines = paragraph("**bold _nested_** and ~~old~~ and **`a*b`**")
        val strong = inlines.first() as MarkdownInline.Strong
        assertTrue(strong.content[1] is MarkdownInline.Emphasis)
        assertTrue(inlines.any { it is MarkdownInline.Strike })
        assertEquals(listOf(MarkdownInline.Code("a*b")), (inlines.last() as MarkdownInline.Strong).content)
        assertEquals(listOf(MarkdownInline.Code("**literal**")), paragraph("`**literal**`"))
        assertEquals(listOf(MarkdownInline.Code("a ` b")), paragraph("``a ` b``"))
        val triple = paragraph("***both***").single() as MarkdownInline.Strong
        assertTrue(triple.content.single() is MarkdownInline.Emphasis)
        val nested = paragraph("*one **two** three*").single() as MarkdownInline.Emphasis
        assertTrue(nested.content.any { it is MarkdownInline.Strong })
    }

    @Test
    fun `malformed and not yet closed inline syntax remains visible during streaming`() {
        listOf("**Target:", "*unfinished", "[site](https://", "`unfinished", "~~unfinished", "a_b_c").forEach { source ->
            assertEquals(source, text(paragraph(source)))
        }
        assertEquals("*literal* and foo_bar_baz", text(paragraph("\\*literal\\* and foo_bar_baz")))
        assertEquals("\\q", text(paragraph("\\q")))
    }

    @Test
    fun `safe links retain labels formatting destination parentheses and optional title`() {
        val link = paragraph("[**site**](https://example.com/a_(b) \"Title\")").single() as MarkdownInline.Link
        assertEquals("https://example.com/a_(b)", link.destination)
        assertTrue(link.label.single() is MarkdownInline.Strong)
        assertEquals("http://example.com", (paragraph("[site](http://example.com)").single() as MarkdownInline.Link).destination)
        assertEquals("mailto:owner@example.com", (paragraph("[email](mailto:owner@example.com)").single() as MarkdownInline.Link).destination)
    }

    @Test
    fun `unsafe schemes relative URLs HTML and images never become active content`() {
        listOf("[x](javascript:alert(1))", "[x](data:text/html,test)", "[x](file:///private/key)",
            "[x](//example.com)", "[x](/relative)", "![alt](https://example.com/image.png)",
            "<script>alert(1)</script>").forEach { source ->
            val parsed = paragraph(source)
            assertFalse(parsed.any { it is MarkdownInline.Link })
            assertEquals(source, text(parsed))
        }
    }

    @Test
    fun `GFM tables align columns and preserve escaped pipes and inline code pipes`() {
        val table = parseMarkdown("| Name | Value |\n| :--- | ---: |\n| **A** | `x|y` |\n| left\\|right | 42 |").single() as MarkdownBlock.Table
        assertEquals(listOf(TableAlignment.LEFT, TableAlignment.RIGHT), table.alignments)
        assertEquals(2, table.headers.size)
        assertEquals("A", text(table.rows[0][0]))
        assertEquals(listOf(MarkdownInline.Code("x|y")), table.rows[0][1])
        assertEquals("left|right", text(table.rows[1][0]))
        val centered = parseMarkdown("| H |\n| :---: |\n| one | extra |").single() as MarkdownBlock.Table
        assertEquals(TableAlignment.CENTER, centered.alignments.single())
        assertEquals(2, centered.rows.single().size)
        val trailingPipe = parseMarkdown("H |\n--- |\nvalue |").single() as MarkdownBlock.Table
        assertEquals("value", text(trailingPipe.rows.single().single()))
    }

    @Test(timeout = 3000)
    fun `adversarial unmatched delimiters have bounded work and lose no content`() {
        val source = "*open ".repeat(15_000)
        assertEquals(source, text(paragraph(source)))
        val nested = "**".repeat(1000) + "body" + "**".repeat(1000)
        assertTrue(text(paragraph(nested)).contains("body"))
    }
}
