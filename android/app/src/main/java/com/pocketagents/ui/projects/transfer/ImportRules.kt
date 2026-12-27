package com.pocketagents.ui.projects.transfer

/**
 * What an import from phone storage carries (R1b). Same excludes and limits as
 * `pa project import`; the values mirror shared/protocol/import-rules.json and
 * ImportRulesContractTest checks them against that file.
 */
object ImportRules {
    /** Never imported: VCS data, dependency folders, OS junk and env files that usually hold secrets. */
    val EXCLUDES: List<String> = listOf(".git", "node_modules", ".DS_Store", "Thumbs.db", ".env", ".env.*", "__pycache__", ".venv")
    const val CHUNK_BYTES = 512 * 1024
    const val MAX_FILE_BYTES = 50L * 1024 * 1024
    const val MAX_FILES = 20_000
    const val MAX_TOTAL_BYTES = 200L * 1024 * 1024

    private val matchers: List<Regex> = EXCLUDES.map(::patternRegex)

    /** `*` matches within one name, `?` one character; a pattern without `/` matches a name at any depth. */
    internal fun patternRegex(pattern: String): Regex {
        val body = buildString {
            for (c in pattern) when (c) {
                '*' -> append("[^/]*")
                '?' -> append("[^/]")
                else -> append(Regex.escape(c.toString()))
            }
        }
        return if (pattern.contains('/')) Regex("^${body.removePrefix(Regex.escape("/"))}(/|$)") else Regex("(^|/)$body(/|$)")
    }

    /** True when [rel] (project-relative, `/` separators) or a folder above it is excluded. */
    fun isExcluded(rel: String): Boolean = matchers.any { it.containsMatchIn(rel) }

    /**
     * A path the runtime accepts: relative, no empty, `.` or `..` parts, no backslash or NUL.
     * Storage providers may hand back any display name, so names are checked before sending.
     */
    fun isSafePath(rel: String): Boolean {
        if (rel.isEmpty() || rel.length > 1024 || rel.startsWith('/') || rel.contains('\\') || rel.contains('\u0000')) return false
        return rel.split('/').none { it.isEmpty() || it == "." || it == ".." }
    }

    /** [wanted], or `name (2).ext`, `name (3).ext`… when it is taken (compared without case). */
    fun uniqueName(wanted: String, taken: Set<String>): String {
        val lower = taken.mapTo(HashSet()) { it.lowercase() }
        if (wanted.lowercase() !in lower) return wanted
        val dot = wanted.lastIndexOf('.')
        val (stem, ext) = if (dot > 0) wanted.substring(0, dot) to wanted.substring(dot) else wanted to ""
        var n = 2
        while ("$stem ($n)$ext".lowercase() in lower) n++
        return "$stem ($n)$ext"
    }

    /** A project name not in [taken]: `Name`, `Name 2`, `Name 3`… */
    fun uniqueProjectName(wanted: String, taken: Collection<String>): String {
        val base = wanted.trim().ifEmpty { "Imported folder" }.take(80)
        val lower = taken.mapTo(HashSet()) { it.lowercase() }
        if (base.lowercase() !in lower) return base
        var n = 2
        while ("$base $n".lowercase() in lower) n++
        return "$base $n"
    }
}

/** One file to copy in: where it goes in the project, its size, and an opaque handle to read it. */
data class SourceFile(val rel: String, val size: Long, val ref: String)

/** The outcome of applying [ImportRules] to what the owner picked. */
data class ImportPlan(
    val files: List<SourceFile>,
    val excluded: Int,
    val tooLarge: Int,
    val unsafe: Int,
) {
    val bytes: Long get() = files.sumOf { it.size }
    val skipped: Int get() = excluded + tooLarge + unsafe

    /** Why nothing can be imported, or null when the plan is fine. */
    fun refusal(): String? = when {
        files.isEmpty() && skipped == 0 -> "There are no files to import."
        files.isEmpty() -> "Nothing to import: every file was skipped (${skipSummary()})."
        files.size > ImportRules.MAX_FILES -> "More than ${"%,d".format(ImportRules.MAX_FILES)} files. Import a smaller folder."
        bytes > ImportRules.MAX_TOTAL_BYTES -> "${TransferFormat.size(bytes)} is more than the 200 MB an import can carry. Import a smaller folder."
        else -> null
    }

    fun skipSummary(): String = listOfNotNull(
        excluded.takeIf { it > 0 }?.let { "$it excluded (.git, node_modules, .env and similar)" },
        tooLarge.takeIf { it > 0 }?.let { "$it over 50 MB" },
        unsafe.takeIf { it > 0 }?.let { "$it with a name that can't be used" },
    ).joinToString(", ")

    companion object {
        /** Files a source listed, filtered by the rules. Exclusion wins over size. */
        fun of(candidates: List<SourceFile>, alreadyExcluded: Int = 0): ImportPlan {
            var excluded = alreadyExcluded
            var tooLarge = 0
            var unsafe = 0
            val kept = ArrayList<SourceFile>()
            for (f in candidates) {
                when {
                    !ImportRules.isSafePath(f.rel) -> unsafe++
                    ImportRules.isExcluded(f.rel) -> excluded++
                    f.size > ImportRules.MAX_FILE_BYTES -> tooLarge++
                    else -> kept += f
                }
            }
            return ImportPlan(kept.sortedBy { it.rel }, excluded, tooLarge, unsafe)
        }
    }
}

object TransferFormat {
    fun size(bytes: Long): String = when {
        bytes < 1024 -> "$bytes B"
        bytes < 1024 * 1024 -> "${(bytes + 512) / 1024} KB"
        else -> "%.1f MB".format(bytes / 1048576.0)
    }

    fun files(n: Int): String = if (n == 1) "1 file" else "${"%,d".format(n)} files"
}
