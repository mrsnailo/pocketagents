package com.pocketagents.ui.markdown

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import com.pocketagents.R
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ClipboardManager
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.ui.theme.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.withContext
import java.net.URI

private val Prose: TextStyle
    @Composable get() = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface)

/** Parsed/styled on Default, then consumed as immutable presentation state. */
internal data class MarkdownDocument(
    val blocks: List<MarkdownBlock>,
    val text: Map<List<MarkdownInline>, AnnotatedString>,
)

/** Bare http(s) URLs in plain text (agents often answer with a raw link). Trailing punctuation stays text. */
private val BARE_URL = Regex("""https?://[^\s<>()\[\]"']+[^\s<>()\[\]"'.,;:!?]""")

private val LinkStyles = TextLinkStyles(style = SpanStyle(textDecoration = TextDecoration.Underline))

internal fun markdownAnnotatedString(content: List<MarkdownInline>): AnnotatedString {
    val builder = AnnotatedString.Builder()
    var inLink = false
    fun appendText(text: String) {
        if (inLink) { builder.append(text); return }
        var at = 0
        BARE_URL.findAll(text).forEach { m ->
            builder.append(text.substring(at, m.range.first))
            builder.pushLink(LinkAnnotation.Url(m.value, styles = LinkStyles))
            builder.append(m.value)
            builder.pop()
            at = m.range.last + 1
        }
        builder.append(text.substring(at))
    }
    fun append(nodes: List<MarkdownInline>) {
        nodes.forEach { node ->
            when (node) {
                is MarkdownInline.Text -> appendText(node.text)
                is MarkdownInline.Code -> {
                    builder.pushStyle(SpanStyle(fontFamily = RobotoMonoFamily))
                    builder.append(node.code)
                    builder.pop()
                }
                is MarkdownInline.Strong -> {
                    builder.pushStyle(SpanStyle(fontWeight = FontWeight.Bold)); append(node.content); builder.pop()
                }
                is MarkdownInline.Emphasis -> {
                    builder.pushStyle(SpanStyle(fontStyle = FontStyle.Italic)); append(node.content); builder.pop()
                }
                is MarkdownInline.Strike -> {
                    builder.pushStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)); append(node.content); builder.pop()
                }
                is MarkdownInline.Link -> {
                    // A link is an explicit user action; never interpret HTML or fetch previews.
                    val scheme = runCatching { URI(node.destination).scheme?.lowercase() }.getOrNull()
                    val safe = scheme in setOf("http", "https", "mailto")
                    if (safe) builder.pushLink(LinkAnnotation.Url(node.destination, styles = LinkStyles))
                    inLink = true
                    append(node.label)
                    inLink = false
                    if (safe) builder.pop()
                }
            }
        }
    }
    append(content)
    return builder.toAnnotatedString()
}

internal fun prepareMarkdown(source: String, previous: MarkdownDocument?): MarkdownDocument {
    val parsed = parseMarkdown(source)
    // Preserve unchanged completed block objects and their styled text while the last block streams.
    val blocks = parsed.mapIndexed { index, block -> previous?.blocks?.getOrNull(index)?.takeIf { it == block } ?: block }
    val text = mutableMapOf<List<MarkdownInline>, AnnotatedString>()
    fun add(content: List<MarkdownInline>) {
        text[content] = previous?.text?.get(content) ?: markdownAnnotatedString(content)
    }
    fun visit(nodes: List<MarkdownBlock>) {
        nodes.forEach { block -> when (block) {
            is MarkdownBlock.Paragraph -> add(block.content)
            is MarkdownBlock.Heading -> add(block.content)
            is MarkdownBlock.ListItem -> add(block.content)
            is MarkdownBlock.Quote -> visit(block.blocks)
            is MarkdownBlock.Table -> { block.headers.forEach(::add); block.rows.forEach { it.forEach(::add) } }
            is MarkdownBlock.Code, MarkdownBlock.Rule -> Unit
        } }
    }
    visit(blocks)
    return MarkdownDocument(blocks, text)
}

/** Native selectable Markdown; no WebView, HTML execution or additional library. */
@Composable
fun MarkdownContent(source: String, modifier: Modifier = Modifier) {
    val latestSource by rememberUpdatedState(source)
    var document by remember { mutableStateOf<MarkdownDocument?>(null) }
    LaunchedEffect(Unit) {
        snapshotFlow { latestSource }.conflate().collect { current ->
            val previous = document
            document = withContext(Dispatchers.Default) { prepareMarkdown(current, previous) }
            // First content renders immediately; subsequent token updates coalesce to <=30 Hz.
            delay(34)
        }
    }
    val clipboard = LocalClipboardManager.current
    SelectionContainer(modifier) {
        document?.let { MarkdownBlocks(it.blocks, it, clipboard) }
    }
}

@Composable
private fun MarkdownBlocks(blocks: List<MarkdownBlock>, document: MarkdownDocument, clipboard: ClipboardManager) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        blocks.forEachIndexed { index, block -> key(index) {
            when (block) {
                is MarkdownBlock.Paragraph -> Text(document.text.getValue(block.content), style = Prose)
                is MarkdownBlock.Heading -> Text(document.text.getValue(block.content), style = Prose.copy(fontWeight = FontWeight.Medium))
                is MarkdownBlock.ListItem -> Row(
                    Modifier.fillMaxWidth().padding(start = (block.indent.coerceIn(0, 8) * 12).dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(if (block.marker in setOf("-", "+", "*")) "•" else block.marker, Modifier.widthIn(min = 14.dp), style = Prose.copy(color = MaterialTheme.colorScheme.onSurfaceVariant))
                    Text(document.text.getValue(block.content), Modifier.weight(1f), style = Prose)
                }
                is MarkdownBlock.Quote -> Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Box(Modifier.width(2.dp).height(22.dp).background(MaterialTheme.colorScheme.outlineVariant))
                    Box(Modifier.weight(1f)) { MarkdownBlocks(block.blocks, document, clipboard) }
                }
                is MarkdownBlock.Code -> MarkdownCode(block, clipboard)
                MarkdownBlock.Rule -> HorizontalDivider(Modifier.padding(vertical = 4.dp), color = MaterialTheme.colorScheme.outlineVariant)
                is MarkdownBlock.Table -> MarkdownTable(block, document)
            }
        } }
    }
}

@Composable
private fun MarkdownCode(block: MarkdownBlock.Code, clipboard: ClipboardManager) {
    val copyDescription = stringResource(R.string.pa_copy_code)
    Surface(Modifier.fillMaxWidth(), color = MaterialTheme.colorScheme.surfaceContainer, shape = RoundedCornerShape(4.dp), border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)) {
        Column(Modifier.padding(horizontal = 10.dp, vertical = 4.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(block.language?.uppercase() ?: stringResource(R.string.pa_code), Modifier.weight(1f),
                    style = TextStyle(fontFamily = RobotoMonoFamily, fontSize = PaType.labelSmall.fontSize, color = MaterialTheme.colorScheme.onSurfaceVariant))
                Box(Modifier.heightIn(min = 48.dp).clickable(role = Role.Button, onClickLabel = copyDescription,
                    onClick = { clipboard.setText(AnnotatedString(block.code)) }).padding(horizontal = 10.dp), contentAlignment = Alignment.Center) {
                    Text(stringResource(R.string.pa_copy), style = TextStyle(fontFamily = RobotoMonoFamily, fontSize = PaType.labelSmall.fontSize, color = MaterialTheme.colorScheme.onSurface))
                }
            }
            Text(block.code, modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(bottom = 10.dp),
                softWrap = false, style = TextStyle(fontFamily = RobotoMonoFamily, fontSize = PaType.bodySmall.fontSize, lineHeight = 20.sp, color = MaterialTheme.colorScheme.onSurface))
        }
    }
}

@Composable
private fun MarkdownTable(block: MarkdownBlock.Table, document: MarkdownDocument) {
    Surface(Modifier.fillMaxWidth(), color = MaterialTheme.colorScheme.surfaceContainer, shape = RoundedCornerShape(4.dp), border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)) {
        Column(Modifier.horizontalScroll(rememberScrollState()).padding(8.dp)) {
            val columns = maxOf(block.headers.size, block.rows.maxOfOrNull { it.size } ?: 0)
            val width = 150.dp
            Row {
                repeat(columns) { column ->
                    val cell = block.headers.getOrNull(column)
                    Text(cell?.let { document.text[it] } ?: AnnotatedString(""), Modifier.width(width).padding(6.dp),
                        style = Prose.copy(fontFamily = RobotoMonoFamily, fontSize = PaType.labelSmall.fontSize, fontWeight = FontWeight.Bold,
                            textAlign = alignment(block.alignments.getOrNull(column))))
                }
            }
            HorizontalDivider(Modifier.width(width * columns), color = MaterialTheme.colorScheme.outlineVariant)
            block.rows.forEach { row -> Row {
                repeat(columns) { column ->
                    val cell = row.getOrNull(column)
                    Text(cell?.let { document.text[it] } ?: AnnotatedString(""), Modifier.width(width).padding(6.dp),
                        style = Prose.copy(fontFamily = RobotoMonoFamily, fontSize = PaType.labelSmall.fontSize,
                            textAlign = alignment(block.alignments.getOrNull(column))))
                }
            } }
        }
    }
}

private fun alignment(value: TableAlignment?): TextAlign = when (value) {
    TableAlignment.CENTER -> TextAlign.Center
    TableAlignment.RIGHT -> TextAlign.End
    else -> TextAlign.Start
}
