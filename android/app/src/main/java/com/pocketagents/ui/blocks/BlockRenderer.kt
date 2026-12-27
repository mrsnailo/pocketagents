package com.pocketagents.ui.blocks

import androidx.compose.foundation.layout.Arrangement
import com.pocketagents.ui.theme.PaIconSize
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import androidx.compose.runtime.remember
import com.pocketagents.ui.BrowserViewModel
import com.pocketagents.ui.BrowserScreen
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.launch

/**
 * Dispatcher that renders the appropriate block composable based on [Block.type].
 *
 * Unknown block types render a graceful fallback placeholder so a malformed
 * block never crashes the chat.
 */
@Composable
fun BlockRenderer(
    block: Block,
    onCopy: () -> Unit = {},
    onOpen: () -> Unit = {},
    browserViewModelFactory: ((String, () -> Unit, android.content.Context?) -> BrowserViewModel)? = null,
    onOpenBrowser: ((Block.Browser) -> Unit)? = null,
) {
    when (block) {
        is Block.Code -> CodeBlock(block, onCopy = onCopy)
        is Block.Table -> TableBlock(block)
        is Block.Math -> MathBlock(block)
        is Block.FileChip -> FileChip(block, onOpen = onOpen)
        is Block.LinkPreview -> LinkPreview(block, onOpen = onOpen)
        is Block.ArtifactCard -> ArtifactCard(block, onOpen = onOpen)
        is Block.Browser -> BrowserBlock(block, onOpenBrowser = onOpenBrowser)
    }
}

/**
 * Browser card (design §6.3): live page title, host + path and task status, with
 * Watch / Take over / Open buttons that open the live view.
 */
@Composable
fun BrowserBlock(
    block: Block.Browser,
    onOpenBrowser: ((Block.Browser) -> Unit)? = null,
) {
    val card = com.pocketagents.ui.BrowserCardPresentation.of(block)
    val needsYou = block.status == "needs_you"
    androidx.compose.material3.Surface(
        shape = androidx.compose.foundation.shape.RoundedCornerShape(16.dp),
        color = if (needsYou) com.pocketagents.ui.theme.LocalPaColors.current.askContainer else MaterialTheme.colorScheme.surfaceContainer,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Icon(
                painter = painterResource(R.drawable.ms_language),
                contentDescription = null,
                tint = if (needsYou) com.pocketagents.ui.theme.LocalPaColors.current.ask else MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(PaIconSize.Standard),
            )
            Column(
                Modifier.weight(1f).semantics(mergeDescendants = true) {
                    contentDescription = "Browser, ${card.title}, ${card.status}"
                },
            ) {
                Text(card.title, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                card.location?.takeIf { it != card.title }?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Text(card.status, style = MaterialTheme.typography.bodySmall.copy(fontWeight = androidx.compose.ui.text.font.FontWeight.Medium),
                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            val action = card.action
            if (action != null && onOpenBrowser != null) {
                PaButton(
                    label = action.label,
                    onClick = { onOpenBrowser(block) },
                    kind = if (action == com.pocketagents.ui.BrowserCardPresentation.Action.TAKE_OVER) PaButtonKind.ASK else PaButtonKind.TONAL,
                )
            }
        }
    }
}

/**
 * Builds a [Block.Code] from a raw code string and optional language.
 */
fun codeBlock(id: String, code: String, language: String? = null): Block.Code =
    Block.Code(id, code, language)

/**
 * Builds a [Block.Table] from headers and rows.
 */
fun tableBlock(id: String, headers: List<String>, rows: List<List<String>>): Block.Table =
    Block.Table(id, headers, rows)

/**
 * Builds a [Block.Math] from LaTeX.
 */
fun mathBlock(id: String, latex: String, display: Boolean = true): Block.Math =
    Block.Math(id, latex, display)

/**
 * Builds a [Block.FileChip] from file metadata.
 */
fun fileBlock(id: String, name: String, sizeBytes: Long, mimeType: String? = null, url: String? = null): Block.FileChip =
    Block.FileChip(id, name, sizeBytes, mimeType, url)

/**
 * Builds a [Block.LinkPreview] from URL metadata.
 */
fun linkPreviewBlock(id: String, url: String, title: String? = null, description: String? = null, imageUrl: String? = null): Block.LinkPreview =
    Block.LinkPreview(id, url, title, description, imageUrl)

/**
 * Builds a [Block.ArtifactCard] from artifact metadata.
 */
fun artifactBlock(id: String, title: String, description: String? = null, artifactType: String? = null, createdAt: Long? = null): Block.ArtifactCard =
    Block.ArtifactCard(id, title, description, artifactType, createdAt)

/**
 * Builds a [Block.Browser] for the browser card.
 */
fun browserBlock(id: String, taskId: String, domain: String, mode: String, title: String? = null): Block.Browser =
    Block.Browser(id, taskId, domain, mode, title)
