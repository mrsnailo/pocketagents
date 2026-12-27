package com.pocketagents.ui.blocks

import androidx.compose.material3.MaterialTheme
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import com.pocketagents.R
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.ui.theme.*

/**
 * Syntax-highlighted code block (design-system §4.10): `#12150F` well, 13 px
 * mono, 12 px language label and a copy key. Content is rendered lazily and
 * scrolls horizontally, never wrapping.
 */
@Composable
fun CodeBlock(block: Block.Code, onCopy: () -> Unit = {}) {
    val highlighted by produceState<List<HighlightedLine>>(emptyList(), block.code, block.language) {
        value = withContext(Dispatchers.Default) { highlight(block.code, block.language) }
    }
    val codeWell = Color(0xFF12150F)
    val codeOn = Color(0xFFE6E8E2)

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        color = codeWell,
        shape = RoundedCornerShape(4.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(modifier = Modifier.padding(10.dp)) {
            // Language tag
            block.language?.let { lang ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 6.dp),
                    horizontalArrangement = androidx.compose.foundation.layout.Arrangement.End,
                ) {
                    Text(
                        text = lang.uppercase(),
                        style = TextStyle(
                            fontFamily = JetBrainsMonoFamily,
                            fontSize = PaType.labelSmall.fontSize,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        ),
                    )
                }
            }

            // Code lines
            Column(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            ) {
                highlighted.forEachIndexed { index, line ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = androidx.compose.ui.Alignment.CenterVertically,
                    ) {
                        if (block.lineNumbers) {
                            Text(
                                text = "${index + 1}",
                                modifier = Modifier
                                    .width(24.dp)
                                    .padding(end = 8.dp),
                                style = TextStyle(
                                    fontFamily = JetBrainsMonoFamily,
                                    fontSize = PaType.bodySmall.fontSize,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                ),
                            )
                        }
                        Text(
                            text = line.text,
                            style = TextStyle(
                                fontFamily = JetBrainsMonoFamily,
                                fontSize = PaType.bodySmall.fontSize,
                                lineHeight = 19.sp,
                                color = when (line.tone) {
                                    CodeTone.COMMENT -> MaterialTheme.colorScheme.onSurfaceVariant
                                    CodeTone.STRING -> MaterialTheme.colorScheme.tertiary
                                    CodeTone.KEYWORD -> MaterialTheme.colorScheme.primary
                                    CodeTone.PLAIN -> codeOn
                                },
                            ),
                            modifier = Modifier.padding(start = if (block.lineNumbers) 0.dp else 0.dp),
                        )
                    }
                }
            }

            // Copy action
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp),
                horizontalArrangement = androidx.compose.foundation.layout.Arrangement.End,
            ) {
                Surface(
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .clickable(onClick = onCopy)
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    color = MaterialTheme.colorScheme.surfaceContainerHigh,
                    shape = RoundedCornerShape(3.dp),
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                ) {
                    Text(
                        text = stringResource(R.string.pa_copy),
                        style = TextStyle(
                            fontFamily = JetBrainsMonoFamily,
                            fontSize = PaType.labelSmall.fontSize,
                            color = MaterialTheme.colorScheme.tertiary,
                        ),
                    )
                }
            }
        }
    }
}

private enum class CodeTone { COMMENT, STRING, KEYWORD, PLAIN }

private data class HighlightedLine(
    val text: String,
    val tone: CodeTone,
)

/**
 * Very small syntax highlighter for common languages. Classifies keywords,
 * strings, comments, and plain text. Falls back to monochrome for unknown
 * languages.
 */
private fun highlight(code: String, language: String?): List<HighlightedLine> {
    val keywords = setOf(
        "fn", "let", "const", "var", "if", "else", "for", "while", "return",
        "class", "interface", "import", "from", "as", "true", "false", "null",
        "def", "async", "await", "try", "catch", "throw", "new", "this",
    )
    val codeLang = (language ?: "text").lowercase()

    return code.lines().map { line ->
        val trimmed = line.trim()
        val color = when {
            trimmed.startsWith("//") || trimmed.startsWith("#") -> CodeTone.COMMENT
            trimmed.startsWith("\"") || trimmed.startsWith("'") -> CodeTone.STRING
            else -> {
                val firstWord = trimmed.split(" ").firstOrNull()
                val isKeyword = firstWord != null && firstWord in keywords
                val looksLikeCall = codeLang in setOf("kotlin", "java", "swift") && firstWord?.endsWith("()") == true
                if (isKeyword || looksLikeCall) CodeTone.KEYWORD else CodeTone.PLAIN
            }
        }
        HighlightedLine(line, color)
    }
}
