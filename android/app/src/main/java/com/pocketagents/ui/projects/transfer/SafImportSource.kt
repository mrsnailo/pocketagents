package com.pocketagents.ui.projects.transfer

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import java.io.IOException
import java.io.InputStream

/** Reads picked folders and documents through the Storage Access Framework. Call off the main thread. */
internal class SafImportSource(private val context: Context) : ImportSource {
    private val resolver get() = context.contentResolver

    override fun scanFolder(treeUri: String, isExcluded: (String) -> Boolean, cancelled: () -> Boolean): ScannedFolder {
        val tree = Uri.parse(treeUri)
        val rootId = DocumentsContract.getTreeDocumentId(tree)
        val name = displayName(DocumentsContract.buildDocumentUriUsingTree(tree, rootId))
            ?: rootId.substringAfterLast(':').substringAfterLast('/')
        val files = ArrayList<SourceFile>()
        var excluded = 0
        val pending = ArrayDeque<Pair<String, String>>()
        pending += rootId to ""
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
        )
        // One past the cap is enough for the plan to refuse; no need to walk a whole phone.
        while (pending.isNotEmpty() && files.size <= ImportRules.MAX_FILES) {
            if (cancelled()) break
            val (docId, prefix) = pending.removeFirst()
            val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId)
            val cursor = resolver.query(children, columns, null, null, null) ?: throw IOException("cannot list $docId")
            cursor.use { c ->
                while (c.moveToNext()) {
                    val childId = c.getString(0) ?: continue
                    val childName = c.getString(1) ?: continue
                    val rel = prefix + childName
                    if (isExcluded(rel)) { excluded++; continue }
                    if (c.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR) {
                        pending += childId to "$rel/"
                    } else {
                        val size = if (c.isNull(3)) 0L else c.getLong(3)
                        files += SourceFile(rel, size, DocumentsContract.buildDocumentUriUsingTree(tree, childId).toString())
                    }
                }
            }
        }
        return ScannedFolder(name.ifBlank { "Imported folder" }, files, excluded)
    }

    override fun describe(uris: List<String>): List<SourceFile> = uris.map { raw ->
        val uri = Uri.parse(raw)
        var name: String? = null
        var size = 0L
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                name = c.getString(0)
                size = if (c.isNull(1)) 0L else c.getLong(1)
            }
        }
        SourceFile(name ?: uri.lastPathSegment?.substringAfterLast('/').orEmpty(), size, raw)
    }

    override fun open(ref: String): InputStream =
        resolver.openInputStream(Uri.parse(ref)) ?: throw IOException("cannot open $ref")

    private fun displayName(uri: Uri): String? =
        resolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
}
