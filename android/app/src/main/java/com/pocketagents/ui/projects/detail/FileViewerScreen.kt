package com.pocketagents.ui.projects.detail

import android.graphics.Bitmap
import com.pocketagents.ui.theme.PaType
import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketagents.R
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonGroup
import com.pocketagents.ui.components.PaButtonGroupOption
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.markdown.MarkdownContent
import com.pocketagents.ui.theme.JetBrainsMonoFamily
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
internal fun FileViewerTopBar(file: ProjectFile, onBack: () -> Unit, onShare: () -> Unit, onSave: () -> Unit, onMore: () -> Unit) {
    TwoLineTopBar(title = file.name, subtitle = file.path, onBack = onBack) {
        IconButton(onClick = onShare) { Icon(painterResource(R.drawable.ms_share), contentDescription = "Share ${file.name}") }
        IconButton(onClick = onSave) { Icon(painterResource(R.drawable.ms_download), contentDescription = "Save ${file.name} to phone") }
        IconButton(onClick = onMore) { Icon(painterResource(R.drawable.ms_more_vert), contentDescription = "More options") }
    }
}

/** Read-only view of one project file: code or text with line numbers, Markdown, an image, or "can't show". */
@Composable
internal fun FileViewerBody(
    viewer: FileViewerState,
    onShare: () -> Unit,
    onSave: () -> Unit,
    onMarkdownRendered: (Boolean) -> Unit,
) {
    val file = viewer.file
    when {
        viewer.error != null -> DetailEmpty("This file could not be opened", viewer.error, R.drawable.ms_draft)
        viewer.loading -> NoteText("Opening ${file.name}…", modifier = Modifier.padding(horizontal = 16.dp, vertical = 20.dp))
        viewer.kind == FileKind.BINARY -> DetailEmpty(
            "This file can't be shown here",
            "${ProjectDetailFormat.size(file.size)} · Share or save it to open it in another app.",
            R.drawable.ms_draft,
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PaButton(label = "Share", onClick = onShare, kind = PaButtonKind.TONAL, height = 48.dp)
                PaButton(label = "Save to phone", onClick = onSave, kind = PaButtonKind.FILLED, height = 48.dp)
            }
        }
        viewer.kind == FileKind.IMAGE -> ImageView(viewer)
        viewer.kind == FileKind.MARKDOWN -> Column(Modifier.fillMaxSize()) {
            Box(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                PaButtonGroup(
                    options = listOf(PaButtonGroupOption("rendered", "Rendered"), PaButtonGroupOption("source", "Source")),
                    selectedId = if (viewer.markdownRendered) "rendered" else "source",
                    onSelect = { onMarkdownRendered(it == "rendered") },
                )
            }
            if (viewer.truncated) TruncatedNote(file)
            if (viewer.markdownRendered) {
                Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp)) {
                    MarkdownContent(viewer.text.orEmpty(), Modifier.fillMaxWidth())
                }
            } else {
                CodeView(viewer.text.orEmpty(), "md", Modifier.weight(1f))
            }
        }
        else -> Column(Modifier.fillMaxSize()) {
            if (viewer.truncated) TruncatedNote(file)
            if (viewer.text.isNullOrEmpty()) {
                DetailEmpty("This file is empty", "${file.name} has no content yet.")
            } else {
                CodeView(viewer.text, if (viewer.kind == FileKind.CODE) ProjectFilesLogic.extension(file.path) else "", Modifier.weight(1f))
            }
        }
    }
}

@Composable
private fun TruncatedNote(file: ProjectFile) {
    NoteText(
        "Showing the first 1 MB of ${ProjectDetailFormat.size(file.size)}. Save it to read the rest.",
        small = true,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
    )
}

private class CodeLines(val lines: List<String>, val tokens: List<List<CodeToken>>, val longest: Int)

private const val MAX_LINE_CHARS = 2000

@Composable
private fun CodeView(text: String, extension: String, modifier: Modifier = Modifier) {
    val prepared by produceState<CodeLines?>(null, text, extension) {
        value = withContext(Dispatchers.Default) {
            val lines = text.replace("\r\n", "\n").split('\n').map { line ->
                val flat = line.replace("\t", "    ")
                if (flat.length > MAX_LINE_CHARS) flat.take(MAX_LINE_CHARS) + " …" else flat
            }
            var inBlock = false
            val tokens = if (extension.isEmpty()) emptyList() else lines.map { line ->
                val r = CodeHighlighter.highlightLine(line, extension, inBlock)
                inBlock = r.inBlockComment
                r.tokens
            }
            CodeLines(lines, tokens, lines.maxOfOrNull { it.length } ?: 0)
        }
    }
    val code = prepared
    if (code == null) {
        NoteText("Opening…", modifier = Modifier.padding(horizontal = 16.dp, vertical = 20.dp))
        return
    }
    val style = TextStyle(fontFamily = JetBrainsMonoFamily, fontSize = PaType.labelSmall.fontSize, lineHeight = 20.sp)
    val measurer = rememberTextMeasurer()
    val charWidth = remember(style) { measurer.measure("0000000000", style).size.width / 10f }
    val density = LocalDensity.current
    val textWidth = with(density) { (charWidth * (code.longest + 2)).toDp() }
    val keyword = SpanStyle(color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Medium)
    val string = SpanStyle(color = MaterialTheme.colorScheme.tertiary)
    val comment = SpanStyle(color = MaterialTheme.colorScheme.onSurfaceVariant, fontStyle = FontStyle.Italic)
    val gutter = MaterialTheme.colorScheme.onSurfaceVariant

    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(16.dp),
        modifier = modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 16.dp),
    ) {
        SelectionContainer {
            Box(Modifier.fillMaxSize().horizontalScroll(rememberScrollState())) {
                LazyColumn(Modifier.width(44.dp + 12.dp + textWidth).widthIn(min = 280.dp), contentPadding = androidx.compose.foundation.layout.PaddingValues(vertical = 12.dp)) {
                    items(count = code.lines.size, key = { it }) { i ->
                        Row {
                            Text(
                                (i + 1).toString(),
                                style = style,
                                color = gutter,
                                textAlign = TextAlign.End,
                                maxLines = 1,
                                modifier = Modifier.width(44.dp).padding(end = 4.dp).clearAndSetSemantics { },
                            )
                            Spacer(Modifier.width(12.dp))
                            Text(
                                colourLine(code.lines[i], code.tokens.getOrNull(i).orEmpty(), keyword, string, comment),
                                style = style,
                                color = MaterialTheme.colorScheme.onSurface,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun colourLine(line: String, tokens: List<CodeToken>, keyword: SpanStyle, string: SpanStyle, comment: SpanStyle): AnnotatedString {
    if (tokens.isEmpty()) return AnnotatedString(line)
    return buildAnnotatedString {
        append(line)
        for (t in tokens) {
            if (t.start >= line.length) continue
            val style = when (t.kind) {
                CodeTokenKind.KEYWORD -> keyword
                CodeTokenKind.STRING -> string
                CodeTokenKind.COMMENT -> comment
            }
            addStyle(style, t.start, minOf(t.end, line.length))
        }
    }
}

private class DecodedImage(val bitmap: Bitmap?, val width: Int, val height: Int)

private const val MAX_IMAGE_SIDE = 2048

@Composable
private fun ImageView(viewer: FileViewerState) {
    val bytes = viewer.image
    val decoded by produceState<DecodedImage?>(null, bytes) {
        value = if (bytes == null) DecodedImage(null, 0, 0) else withContext(Dispatchers.Default) {
            runCatching {
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                var sample = 1
                while (bounds.outWidth / sample > MAX_IMAGE_SIDE || bounds.outHeight / sample > MAX_IMAGE_SIDE) sample *= 2
                val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
                DecodedImage(bitmap, bounds.outWidth, bounds.outHeight)
            }.getOrElse { DecodedImage(null, 0, 0) }
        }
    }
    val image = decoded
    when {
        image == null -> NoteText("Opening ${viewer.file.name}…", modifier = Modifier.padding(horizontal = 16.dp, vertical = 20.dp))
        image.bitmap == null -> DetailEmpty(
            "This image can't be shown",
            "${ProjectDetailFormat.size(viewer.file.size)} · Share or save it to open it in another app.",
            R.drawable.ms_image,
        )
        else -> Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Image(
                bitmap = image.bitmap.asImageBitmap(),
                contentDescription = "Image ${viewer.file.name}",
                contentScale = ContentScale.Fit,
                modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)),
            )
            Spacer(Modifier.height(8.dp))
            NoteText("${image.width} × ${image.height} · ${ProjectDetailFormat.size(viewer.file.size)}", small = true)
        }
    }
}
