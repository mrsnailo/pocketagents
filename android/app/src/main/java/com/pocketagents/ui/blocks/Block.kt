package com.pocketagents.ui.blocks

/**
 * A deferred block attached to a chat message. Blocks are rendered on demand
 * (lazily) rather than inlined in the initial message payload.
 *
 * Each block carries a stable [id] for diffing, a [type] used by [BlockRenderer]
 * to dispatch to the correct composable, and a [payload] whose shape depends on
 * the type.
 */
sealed class Block(
    val id: String,
    val type: String,
    val payload: Any?,
) {
    class Code(
        id: String,
        val code: String,
        val language: String? = null,
        val lineNumbers: Boolean = false,
    ) : Block(id, "code", code)

    class Table(
        id: String,
        val headers: List<String>,
        val rows: List<List<String>>,
    ) : Block(id, "table", headers)

    class Math(
        id: String,
        val latex: String,
        val display: Boolean = true,
    ) : Block(id, "math", latex)

    class FileChip(
        id: String,
        val name: String,
        val sizeBytes: Long,
        val mimeType: String? = null,
        val url: String? = null,
        /** Path in the chat's project folder, for a file the owner attached. */
        val path: String? = null,
        /** `project` or `upload` for an attached file. */
        val source: String? = null,
    ) : Block(id, "file", name)

    class LinkPreview(
        id: String,
        val url: String,
        val title: String?,
        val description: String?,
        val imageUrl: String?,
    ) : Block(id, "link", url)

    class ArtifactCard(
        id: String,
        val title: String,
        val description: String?,
        val artifactType: String?,
        val createdAt: Long?,
    ) : Block(id, "artifact", title)

    /** Browser task card (design §4.3); [status] is waiting | active | closed. */
    class Browser(
        id: String,
        val taskId: String,
        val domain: String,
        val mode: String,
        val title: String?,
        val status: String = "active",
        val url: String? = null,
        /** Takeover reason while `needs_you` (login, captcha…). */
        val reason: String? = null,
        val message: String? = null,
        /** Distinct pages visited; shown when closed. */
        val pages: Int = 0,
    ) : Block(id, "browser", taskId)
}
