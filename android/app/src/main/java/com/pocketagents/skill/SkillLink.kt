package com.pocketagents.skill

import java.net.URI

/**
 * Parsed form of a skill add-from-link input (spec section 4.1).
 * Pure Kotlin - no Android framework, JVM-testable.
 */
sealed class SkillLink {
    object Invalid : SkillLink()
    data class PastedContent(val content: String) : SkillLink()
    data class GithubRepo(val owner: String, val repo: String) : SkillLink()
    data class GithubFile(val owner: String, val repo: String, val ref: String, val path: String) : SkillLink()
    data class RawFile(val owner: String, val repo: String, val ref: String, val path: String) : SkillLink()
    data class SkillsSh(val owner: String, val repo: String, val skill: String?) : SkillLink()
    data class ClawHub(val owner: String, val slug: String) : SkillLink()
}

/**
 * Parses a user-pasted skill link into a [SkillLink].
 *
 * Accepted:
 *   - owner/repo[/path][@ref] -> GitHub shorthand
 *   - github.com/owner/repo -> every SKILL.md in default branch
 *   - github.com/owner/repo/tree/ref/path -> one skill at path
 *   - github.com/owner/repo/blob/ref/path/SKILL.md -> one skill
 *   - raw.githubusercontent.com/owner/repo/ref/path -> one skill
 *   - skills.sh/owner/repo[/skill] -> skills.sh index over GitHub
 *   - clawhub.ai/owner/slug -> ClawHub manifest
 *   - text starting with --- frontmatter -> pasted content
 *   - http://... -> rejected (Invalid)
 */
private val SHORTHAND = Regex("^([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]+)((?:/[A-Za-z0-9._-]+)*)(?:@([A-Za-z0-9._/-]+))?$")

fun parseSkillLink(input: String): SkillLink {
    val trimmed = input.trim()
    if (trimmed.isBlank()) return SkillLink.Invalid

    if (trimmed.startsWith("---\n") || trimmed.startsWith("---\r\n")) {
        return SkillLink.PastedContent(trimmed)
    }

    val lower = trimmed.lowercase()
    if (lower.startsWith("http://")) {
        return SkillLink.Invalid // Plain HTTP is strictly rejected
    }

    // GitHub shorthand owner/repo[/path][@ref] (mirrors runtime parseSkillLink).
    // The owner has no dot, so bare hosts like skills.sh/o/r never match here.
    val shorthand = SHORTHAND.matchEntire(trimmed)
    if (shorthand != null) {
        val (owner, repo, rawPath, ref) = shorthand.destructured
        val path = rawPath.removePrefix("/")
        if (path.split("/").any { it == ".." || it == "." }) return SkillLink.Invalid
        return if (path.isEmpty() && ref.isEmpty()) SkillLink.GithubRepo(owner, repo)
        else SkillLink.GithubFile(owner = owner, repo = repo, ref = ref.ifEmpty { "HEAD" }, path = path)
    }

    // Strip https:// prefix if present for specialized domain matching
    val unstripped = if (lower.startsWith("https://")) trimmed.substring(8) else trimmed

    // skills.sh: skills.sh/owner/repo[/skill]
    val skillsSh = Regex("^skills\\.sh/([^/?#]+)/([^/?#]+)(?:/(.*))?$").find(unstripped)
    if (skillsSh != null) {
        return SkillLink.SkillsSh(
            owner = skillsSh.groupValues[1],
            repo = skillsSh.groupValues[2],
            skill = skillsSh.groupValues[3].takeIf { it.isNotEmpty() },
        )
    }

    // ClawHub: clawhub.ai/owner/slug
    val clawhub = Regex("^clawhub\\.ai/([^/?#]+)/([^/?#]+)$").find(unstripped)
    if (clawhub != null) {
        return SkillLink.ClawHub(owner = clawhub.groupValues[1], slug = clawhub.groupValues[2])
    }

    return parseWebSkillLink("https://$unstripped")
}

private fun parseWebSkillLink(input: String): SkillLink {
    try {
        val uri = URI(input)
        val host = uri.host ?: return SkillLink.Invalid
        val path = uri.path ?: ""
        val segments = path.split("/").filter { it.isNotEmpty() }

        when (host.lowercase()) {
            "github.com" -> {
                if (segments.size < 2) return SkillLink.Invalid
                val owner = segments[0]
                val repo = segments[1]
                if (segments.size == 2) {
                    return SkillLink.GithubRepo(owner = owner, repo = repo)
                }
                val kind = segments[2]
                if (kind == "tree" || kind == "blob") {
                    if (segments.size < 4) return SkillLink.Invalid
                    val ref = segments[3]
                    val skillPath = segments.subList(4, segments.size).joinToString("/")
                    return SkillLink.GithubFile(owner = owner, repo = repo, ref = ref, path = skillPath)
                }
                return SkillLink.Invalid
            }
            "raw.githubusercontent.com" -> {
                if (segments.size < 4) return SkillLink.Invalid
                val owner = segments[0]
                val repo = segments[1]
                val ref = segments[2]
                val skillPath = segments.subList(3, segments.size).joinToString("/")
                return SkillLink.RawFile(owner = owner, repo = repo, ref = ref, path = skillPath)
            }
        }
    } catch (_: Exception) {
        return SkillLink.Invalid
    }
    return SkillLink.Invalid
}
