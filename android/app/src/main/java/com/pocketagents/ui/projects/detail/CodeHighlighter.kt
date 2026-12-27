package com.pocketagents.ui.projects.detail

/** Token classes of the read-only file viewer. */
enum class CodeTokenKind { COMMENT, STRING, KEYWORD }

/** A coloured span of one line: [start, end) in the line's characters. */
data class CodeToken(val start: Int, val end: Int, val kind: CodeTokenKind)

/**
 * Small language-agnostic colouring for the file viewer: line and block comments, quoted
 * strings and common keywords. It reads one line at a time and carries only "inside a block
 * comment" between lines, so a 1 MB file costs one pass.
 */
object CodeHighlighter {
    private val KEYWORDS = setOf(
        "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "def", "default", "do", "else", "enum",
        "export", "extends", "false", "final", "finally", "fn", "for", "from", "fun", "func", "function", "if", "implements", "import", "in",
        "interface", "internal", "is", "let", "match", "new", "nil", "None", "null", "object", "override", "package", "private", "protected",
        "public", "return", "self", "static", "struct", "super", "switch", "this", "throw", "true", "True", "False", "try", "type", "typeof",
        "undefined", "use", "val", "var", "void", "when", "while", "with", "yield",
    )
    private val HASH_COMMENT = setOf(
        "py", "rb", "sh", "bash", "zsh", "fish", "yaml", "yml", "toml", "ini", "cfg", "conf", "properties", "env", "gitignore", "dockerfile",
        "makefile", "pl", "r", "tf", "ps1",
    )
    private val NO_SLASH_COMMENT = setOf("py", "rb", "sh", "bash", "zsh", "fish", "yaml", "yml", "toml", "ini", "html", "htm", "xml", "svg", "md", "json")

    data class LineResult(val tokens: List<CodeToken>, val inBlockComment: Boolean)

    fun highlightLine(line: String, extension: String, startsInBlockComment: Boolean = false): LineResult {
        val tokens = mutableListOf<CodeToken>()
        val hash = extension in HASH_COMMENT
        val slash = extension !in NO_SLASH_COMMENT
        var i = 0
        var inBlock = startsInBlockComment
        val n = line.length
        while (i < n) {
            if (inBlock) {
                val close = line.indexOf("*/", i)
                if (close < 0) { tokens += CodeToken(i, n, CodeTokenKind.COMMENT); return LineResult(tokens, true) }
                tokens += CodeToken(i, close + 2, CodeTokenKind.COMMENT)
                i = close + 2
                inBlock = false
                continue
            }
            val c = line[i]
            when {
                slash && c == '/' && i + 1 < n && line[i + 1] == '/' -> { tokens += CodeToken(i, n, CodeTokenKind.COMMENT); return LineResult(tokens, false) }
                slash && c == '/' && i + 1 < n && line[i + 1] == '*' -> { inBlock = true; val close = line.indexOf("*/", i + 2)
                    if (close < 0) { tokens += CodeToken(i, n, CodeTokenKind.COMMENT); return LineResult(tokens, true) }
                    tokens += CodeToken(i, close + 2, CodeTokenKind.COMMENT); i = close + 2; inBlock = false }
                hash && c == '#' -> { tokens += CodeToken(i, n, CodeTokenKind.COMMENT); return LineResult(tokens, false) }
                c == '"' || c == '\'' || c == '`' -> {
                    var j = i + 1
                    while (j < n && line[j] != c) { if (line[j] == '\\') j++; j++ }
                    val end = minOf(j + 1, n)
                    tokens += CodeToken(i, end, CodeTokenKind.STRING)
                    i = end
                }
                c.isLetter() || c == '_' -> {
                    var j = i + 1
                    while (j < n && (line[j].isLetterOrDigit() || line[j] == '_')) j++
                    if (line.substring(i, j) in KEYWORDS) tokens += CodeToken(i, j, CodeTokenKind.KEYWORD)
                    i = j
                }
                else -> i++
            }
        }
        return LineResult(tokens, inBlock)
    }

    /** Tokens for every line of [text]. */
    fun highlight(text: String, extension: String): List<List<CodeToken>> {
        var inBlock = false
        return text.split('\n').map { line ->
            val r = highlightLine(line, extension, inBlock)
            inBlock = r.inBlockComment
            r.tokens
        }
    }
}
