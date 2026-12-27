package com.pocketagents.ui.markdown

import java.net.URI
import java.util.Locale

sealed interface MarkdownBlock {
    data class Paragraph(val content: List<MarkdownInline>) : MarkdownBlock
    data class Heading(val level: Int, val content: List<MarkdownInline>) : MarkdownBlock
    /** Indentation is measured in source columns; nested items follow their parent in order. */
    data class ListItem(val marker: String, val indent: Int, val content: List<MarkdownInline>) : MarkdownBlock
    data class Quote(val blocks: List<MarkdownBlock>) : MarkdownBlock
    data class Code(val language: String?, val code: String) : MarkdownBlock
    data object Rule : MarkdownBlock
    data class Table(
        val headers: List<List<MarkdownInline>>,
        val rows: List<List<List<MarkdownInline>>>,
        val alignments: List<TableAlignment>,
    ) : MarkdownBlock
}

enum class TableAlignment { LEFT, CENTER, RIGHT }

sealed interface MarkdownInline {
    data class Text(val text: String) : MarkdownInline
    data class Strong(val content: List<MarkdownInline>) : MarkdownInline
    data class Emphasis(val content: List<MarkdownInline>) : MarkdownInline
    data class Strike(val content: List<MarkdownInline>) : MarkdownInline
    data class Code(val code: String) : MarkdownInline
    data class Link(val label: List<MarkdownInline>, val destination: String) : MarkdownInline
}

/** Parses display data only. HTML and images remain literal text; no content is executed or fetched. */
fun parseMarkdown(source: String): List<MarkdownBlock> =
    BlockParser(source.replace("\r\n", "\n").replace('\r', '\n').split('\n')).parse()

private const val MAX_QUOTE_DEPTH = 8
private const val MAX_INLINE_DEPTH = 16
private val headingPattern = Regex("^ {0,3}(#{1,6})(?:[ \\t]+|$)(.*)$")
private val listPattern = Regex("^([ \\t]*)([-+*]|[0-9]{1,9}[.)])([ \\t]+)(.*)$")
private val quotePattern = Regex("^ {0,3}>[ \\t]?(.*)$")
private val tableDelimiterPattern = Regex(":?-{3,}:?")

private data class Fence(val character: Char, val width: Int, val language: String?)

private fun openingFence(line: String): Fence? {
    val indent = line.takeWhile { it == ' ' }.length
    if (indent > 3 || indent >= line.length) return null
    val character = line[indent]
    if (character != '`' && character != '~') return null
    val end = runEnd(line, indent, character)
    if (end - indent < 3) return null
    val info = line.substring(end).trim()
    if (character == '`' && '`' in info) return null
    return Fence(character, end - indent, info.takeIf { it.isNotEmpty() }?.takeWhile { !it.isWhitespace() })
}

private fun closesFence(line: String, fence: Fence): Boolean {
    val indent = line.takeWhile { it == ' ' }.length
    if (indent > 3 || indent >= line.length || line[indent] != fence.character) return false
    val end = runEnd(line, indent, fence.character)
    return end - indent >= fence.width && line.substring(end).isBlank()
}

private fun isRule(line: String): Boolean {
    if (line.takeWhile { it == ' ' }.length > 3) return false
    val compact = line.filterNot { it == ' ' || it == '\t' }
    return compact.length >= 3 && compact[0] in "-*_" && compact.all { it == compact[0] }
}

private fun columns(prefix: String): Int = prefix.fold(0) { count, character ->
    if (character == '\t') (count / 4 + 1) * 4 else count + 1
}

private fun stripColumns(line: String, count: Int): String {
    var offset = 0
    var consumed = 0
    while (offset < line.length && consumed < count && (line[offset] == ' ' || line[offset] == '\t')) {
        consumed = if (line[offset] == '\t') (consumed / 4 + 1) * 4 else consumed + 1
        offset++
    }
    return line.substring(offset)
}

private class BlockParser(private val lines: List<String>, private val quoteDepth: Int = 0) {
    fun parse(): List<MarkdownBlock> {
        val blocks = mutableListOf<MarkdownBlock>()
        var index = 0
        while (index < lines.size) {
            val line = lines[index]
            if (line.isBlank()) { index++; continue }
            val fence = openingFence(line)
            if (fence != null) {
                val body = mutableListOf<String>()
                index++
                while (index < lines.size && !closesFence(lines[index], fence)) body.add(lines[index++])
                if (index < lines.size) index++
                blocks.add(MarkdownBlock.Code(fence.language, body.joinToString("\n")))
                continue
            }
            val heading = headingPattern.matchEntire(line)
            if (heading != null) {
                val text = heading.groupValues[2].replace(Regex("[ \\t]+#+[ \\t]*$"), "").trimEnd()
                blocks.add(MarkdownBlock.Heading(heading.groupValues[1].length, inline(text)))
                index++; continue
            }
            if (isRule(line)) { blocks.add(MarkdownBlock.Rule); index++; continue }
            if (quoteDepth < MAX_QUOTE_DEPTH && quotePattern.matches(line)) {
                val quoted = mutableListOf<String>()
                while (index < lines.size) {
                    val match = quotePattern.matchEntire(lines[index]) ?: break
                    quoted.add(match.groupValues[1]); index++
                }
                blocks.add(MarkdownBlock.Quote(BlockParser(quoted, quoteDepth + 1).parse()))
                continue
            }
            val list = listPattern.matchEntire(line)
            if (list != null) {
                val indent = columns(list.groupValues[1])
                val contentIndent = columns(list.groupValues[1] + list.groupValues[2] + list.groupValues[3])
                val body = mutableListOf(list.groupValues[4])
                index++
                while (index < lines.size) {
                    val next = lines[index]
                    // A nested marker becomes a separate ListItem, preserving its source indentation.
                    if (listPattern.matches(next) || startsBlock(index)) break
                    if (next.isBlank()) {
                        val following = lines.getOrNull(index + 1)
                        if (following != null && following.isNotBlank() &&
                            columns(following.takeWhile { it == ' ' || it == '\t' }) >= contentIndent &&
                            !listPattern.matches(following) && !startsBlock(index + 1)) {
                            body.add(""); index++; continue
                        }
                        break
                    }
                    body.add(stripColumns(next, contentIndent)); index++
                }
                blocks.add(MarkdownBlock.ListItem(list.groupValues[2], indent, inline(body.joinToString("\n"))))
                continue
            }
            val tableAlignments = tableAt(index)
            if (tableAlignments != null) {
                val headers = splitTableRow(line).map(::inline)
                index += 2
                val rows = mutableListOf<List<List<MarkdownInline>>>()
                while (index < lines.size && lines[index].isNotBlank() && hasTablePipe(lines[index]) && !startsBlock(index)) {
                    // Preserve surplus cells rather than silently dropping model output.
                    val cells = splitTableRow(lines[index++]).toMutableList()
                    while (cells.size < headers.size) cells.add("")
                    rows.add(cells.map(::inline))
                }
                blocks.add(MarkdownBlock.Table(headers, rows, tableAlignments))
                continue
            }
            val paragraph = mutableListOf(line)
            index++
            while (index < lines.size && lines[index].isNotBlank() && !startsBlock(index) && tableAt(index) == null) {
                paragraph.add(lines[index++])
            }
            blocks.add(MarkdownBlock.Paragraph(inline(paragraph.joinToString("\n"))))
        }
        return blocks
    }

    private fun startsBlock(index: Int): Boolean {
        val line = lines[index]
        return openingFence(line) != null || headingPattern.matches(line) || isRule(line) ||
            listPattern.matches(line) || quoteDepth < MAX_QUOTE_DEPTH && quotePattern.matches(line)
    }

    private fun tableAt(index: Int): List<TableAlignment>? {
        if (index + 1 >= lines.size || !hasTablePipe(lines[index])) return null
        val headers = splitTableRow(lines[index])
        val delimiters = splitTableRow(lines[index + 1])
        if (headers.size != delimiters.size || delimiters.isEmpty() || !delimiters.all { tableDelimiterPattern.matches(it.trim()) }) return null
        return delimiters.map { cell ->
            when {
                cell.startsWith(':') && cell.endsWith(':') -> TableAlignment.CENTER
                cell.endsWith(':') -> TableAlignment.RIGHT
                else -> TableAlignment.LEFT
            }
        }
    }
}

private fun hasTablePipe(line: String): Boolean {
    val trimmed = line.trim()
    if (splitTableRow(line).size > 1 || trimmed.startsWith('|')) return true
    if (!trimmed.endsWith('|')) return false
    val backslashes = trimmed.dropLast(1).takeLastWhile { it == '\\' }.length
    return backslashes % 2 == 0
}

/** Unescaped pipes inside backtick code spans do not split table cells. */
private fun splitTableRow(line: String): List<String> {
    val cells = mutableListOf<String>()
    val cell = StringBuilder()
    var index = 0
    var codeWidth = 0
    while (index < line.length) {
        when {
            line[index] == '\\' && index + 1 < line.length -> {
                cell.append(line[index++]); cell.append(line[index++])
            }
            line[index] == '`' -> {
                val end = runEnd(line, index, '`')
                val width = end - index
                if (codeWidth == 0) codeWidth = width else if (codeWidth == width) codeWidth = 0
                cell.append(line, index, end); index = end
            }
            line[index] == '|' && codeWidth == 0 -> { cells.add(cell.toString().trim()); cell.clear(); index++ }
            else -> cell.append(line[index++])
        }
    }
    cells.add(cell.toString().trim())
    if (line.trimStart().startsWith('|') && cells.firstOrNull().isNullOrEmpty()) cells.removeAt(0)
    if (line.trimEnd().endsWith('|') && cells.lastOrNull().isNullOrEmpty()) cells.removeAt(cells.lastIndex)
    return cells
}

private fun inline(source: String): List<MarkdownInline> = InlineParser(source).parse()

/** A shared scan budget bounds malformed-input searches, while retaining the remainder as literal text. */
private class ScanBudget(length: Int) {
    private var remaining = (length.toLong() * 32 + 128).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
    fun consume(): Boolean { if (remaining <= 0) return false; remaining--; return true }
}

private class InlineParser(
    private val source: String,
    private val depth: Int = 0,
    private val budget: ScanBudget = ScanBudget(source.length),
    private val allowLinks: Boolean = true,
) {
    fun parse(): List<MarkdownInline> {
        if (source.isEmpty()) return emptyList()
        if (depth >= MAX_INLINE_DEPTH) return listOf(MarkdownInline.Text(source))
        val result = mutableListOf<MarkdownInline>()
        val literal = StringBuilder()
        fun flush() { if (literal.isNotEmpty()) { result.add(MarkdownInline.Text(literal.toString())); literal.clear() } }
        var index = 0
        while (index < source.length) {
            if (!budget.consume()) { literal.append(source.substring(index)); break }
            val character = source[index]
            if (character == '\\' && index + 1 < source.length && isPunctuation(source[index + 1])) {
                literal.append(source[index + 1]); index += 2; continue
            }
            if (character == '`') {
                val end = runEnd(source, index, '`')
                val closing = findCodeClose(end, end - index)
                if (closing != null) {
                    flush()
                    var code = source.substring(end, closing).replace('\n', ' ')
                    if (code.length >= 2 && code.first() == ' ' && code.last() == ' ' && code.any { it != ' ' }) code = code.drop(1).dropLast(1)
                    result.add(MarkdownInline.Code(code)); index = closing + end - index; continue
                }
                literal.append(source, index, end); index = end; continue
            }
            if (allowLinks && (character == '[' || character == '!' && source.getOrNull(index + 1) == '[')) {
                val image = character == '!'
                val start = if (image) index + 1 else index
                val link = readLink(start)
                if (link != null) {
                    if (image || !safeDestination(link.destination)) {
                        literal.append(source, index, link.end)
                    } else {
                        flush()
                        result.add(MarkdownInline.Link(
                            InlineParser(link.label, depth + 1, budget, allowLinks = false).parse(), link.destination))
                    }
                    index = link.end; continue
                }
            }
            if (character == '*' || character == '_' || character == '~') {
                val end = runEnd(source, index, character)
                val openingWidth = end - index
                val width = if (openingWidth >= 2) 2 else 1
                val usable = character != '~' || openingWidth >= 2
                if (usable && canOpen(index, end, character)) {
                    val closing = findDelimiterClose(index + width, character, width, openingWidth)
                    if (closing != null && closing > index + width) {
                        flush()
                        val children = InlineParser(source.substring(index + width, closing), depth + 1, budget, allowLinks).parse()
                        result.add(when {
                            character == '~' -> MarkdownInline.Strike(children)
                            width == 2 -> MarkdownInline.Strong(children)
                            else -> MarkdownInline.Emphasis(children)
                        })
                        index = closing + width; continue
                    }
                }
                literal.append(source, index, end); index = end; continue
            }
            literal.append(character); index++
        }
        flush()
        return result
    }

    private fun findCodeClose(start: Int, width: Int): Int? {
        var index = start
        while (index < source.length) {
            if (!budget.consume()) return null
            if (source[index] == '`') {
                val end = runEnd(source, index, '`')
                if (end - index == width) return index
                index = end
            } else index++
        }
        return null
    }

    private fun findDelimiterClose(start: Int, character: Char, width: Int, openingWidth: Int): Int? {
        var index = start
        while (index < source.length) {
            if (!budget.consume()) return null
            if (source[index] == '\\') { index += 2; continue }
            if (source[index] == '`') {
                val end = runEnd(source, index, '`')
                val closing = findCodeClose(end, end - index)
                if (closing != null) { index = closing + end - index; continue }
                index = end; continue
            }
            if (source[index] == character) {
                val end = runEnd(source, index, character)
                val runWidth = end - index
                if (runWidth >= width && (width != 1 || runWidth == 1) && canClose(index, end, character)) {
                    val nestedWidth = openingWidth - width
                    return if (nestedWidth > 0 && runWidth >= openingWidth) index + nestedWidth else index
                }
                index = end
            } else index++
        }
        return null
    }

    private fun canOpen(start: Int, end: Int, character: Char): Boolean {
        val before = source.getOrNull(start - 1)
        val after = source.getOrNull(end)
        val left = after != null && !after.isWhitespace() &&
            (!isPunctuation(after) || before == null || before.isWhitespace() || isPunctuation(before))
        val right = before != null && !before.isWhitespace() &&
            (!isPunctuation(before) || after == null || after.isWhitespace() || isPunctuation(after))
        return left && (character != '_' || !right || before != null && isPunctuation(before))
    }

    private fun canClose(start: Int, end: Int, character: Char): Boolean {
        val before = source.getOrNull(start - 1)
        val after = source.getOrNull(end)
        val right = before != null && !before.isWhitespace() &&
            (!isPunctuation(before) || after == null || after.isWhitespace() || isPunctuation(after))
        val left = after != null && !after.isWhitespace() &&
            (!isPunctuation(after) || before == null || before.isWhitespace() || isPunctuation(before))
        return right && (character != '_' || !left || after != null && isPunctuation(after))
    }

    private data class ParsedLink(val label: String, val destination: String, val end: Int)

    private fun readLink(start: Int): ParsedLink? {
        var index = start + 1
        var nesting = 1
        while (index < source.length) {
            if (!budget.consume()) return null
            when (source[index]) {
                '\\' -> { index += 2; continue }
                '[' -> { nesting++; if (nesting > MAX_INLINE_DEPTH) return null }
                ']' -> { nesting--; if (nesting == 0) break }
            }
            index++
        }
        if (nesting != 0 || source.getOrNull(index + 1) != '(') return null
        val label = source.substring(start + 1, index)
        val destinationStart = index + 2
        index = destinationStart
        nesting = 1
        while (index < source.length) {
            if (!budget.consume()) return null
            when (source[index]) {
                '\\' -> { index += 2; continue }
                '(' -> { nesting++; if (nesting > MAX_INLINE_DEPTH) return null }
                ')' -> { nesting--; if (nesting == 0) break }
            }
            index++
        }
        if (nesting != 0) return null
        val rawDestination = source.substring(destinationStart, index).trim()
        val destination = extractDestination(rawDestination) ?: return null
        return ParsedLink(label, destination, index + 1)
    }
}

private fun extractDestination(raw: String): String? {
    val end: Int
    val destination: String
    if (raw.startsWith('<')) {
        end = raw.indexOf('>') + 1
        if (end <= 0) return null
        destination = raw.substring(1, end - 1)
    } else {
        var index = 0
        while (index < raw.length && !raw[index].isWhitespace()) {
            index += if (raw[index] == '\\' && index + 1 < raw.length) 2 else 1
        }
        end = index
        destination = raw.substring(0, end)
    }
    val tail = raw.substring(end).trim()
    if (tail.isNotEmpty() && !(tail.length >= 2 &&
            (tail.first() == '"' && tail.last() == '"' || tail.first() == '\'' && tail.last() == '\'' || tail.first() == '(' && tail.last() == ')'))) return null
    val unescaped = StringBuilder()
    var index = 0
    while (index < destination.length) {
        if (destination[index] == '\\' && index + 1 < destination.length && isPunctuation(destination[index + 1])) index++
        unescaped.append(destination[index++])
    }
    return unescaped.toString()
}

private fun safeDestination(destination: String): Boolean {
    if (destination.isBlank() || destination.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) return false
    val uri = runCatching { URI(destination) }.getOrNull() ?: return false
    return when (uri.scheme?.lowercase(Locale.ROOT)) {
        "http", "https" -> !uri.host.isNullOrBlank()
        "mailto" -> !uri.rawSchemeSpecificPart.isNullOrBlank()
        else -> false
    }
}

private fun runEnd(source: String, start: Int, character: Char): Int {
    var end = start
    while (end < source.length && source[end] == character) end++
    return end
}

private fun isPunctuation(character: Char): Boolean {
    if (character in "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~") return true
    return when (Character.getType(character)) {
        Character.CONNECTOR_PUNCTUATION.toInt(), Character.DASH_PUNCTUATION.toInt(),
        Character.START_PUNCTUATION.toInt(), Character.END_PUNCTUATION.toInt(),
        Character.INITIAL_QUOTE_PUNCTUATION.toInt(), Character.FINAL_QUOTE_PUNCTUATION.toInt(),
        Character.OTHER_PUNCTUATION.toInt() -> true
        else -> false
    }
}
