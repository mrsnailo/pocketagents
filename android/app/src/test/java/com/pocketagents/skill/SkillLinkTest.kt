package com.pocketagents.skill

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SkillLinkTest {

    @Test
    fun `github repo parses as GithubRepo`() {
        val link = parseSkillLink("github.com/anthropics/skills")
        assertTrue(link is SkillLink.GithubRepo)
        val f = link as SkillLink.GithubRepo
        assertEquals("anthropics", f.owner)
        assertEquals("skills", f.repo)
    }

    @Test
    fun `github tree path parses as GithubFile`() {
        val link = parseSkillLink("github.com/o/r/tree/main/skills/pdf")
        assertTrue(link is SkillLink.GithubFile)
        val f = link as SkillLink.GithubFile
        assertEquals("o", f.owner)
        assertEquals("r", f.repo)
        assertEquals("main", f.ref)
        assertEquals("skills/pdf", f.path)
    }

    @Test
    fun `github blob path parses as GithubFile`() {
        val link = parseSkillLink("github.com/o/r/blob/main/skills/pdf/SKILL.md")
        assertTrue(link is SkillLink.GithubFile)
        val f = link as SkillLink.GithubFile
        assertEquals("main", f.ref)
        assertEquals("skills/pdf/SKILL.md", f.path)
    }

    @Test
    fun `raw github url parses as RawFile`() {
        val link = parseSkillLink("raw.githubusercontent.com/o/r/v1.2/skills/pdf/SKILL.md")
        assertTrue(link is SkillLink.RawFile)
        val f = link as SkillLink.RawFile
        assertEquals("o", f.owner)
        assertEquals("r", f.repo)
        assertEquals("v1.2", f.ref)
        assertEquals("skills/pdf/SKILL.md", f.path)
    }

    @Test
    fun `skills sh without skill parses as SkillsSh`() {
        val link = parseSkillLink("skills.sh/owner/repo")
        assertTrue(link is SkillLink.SkillsSh)
        val s = link as SkillLink.SkillsSh
        assertEquals("owner", s.owner)
        assertEquals("repo", s.repo)
        assertEquals(null, s.skill)
    }

    @Test
    fun `skills sh with skill parses as SkillsSh`() {
        val link = parseSkillLink("skills.sh/owner/repo/my-skill")
        assertTrue(link is SkillLink.SkillsSh)
        val s = link as SkillLink.SkillsSh
        assertEquals("my-skill", s.skill)
    }

    @Test
    fun `skills sh with https prefix parses as SkillsSh`() {
        val link = parseSkillLink("https://skills.sh/owner/repo/my-skill")
        assertTrue(link is SkillLink.SkillsSh)
        val s = link as SkillLink.SkillsSh
        assertEquals("owner", s.owner)
        assertEquals("repo", s.repo)
        assertEquals("my-skill", s.skill)
    }

    @Test
    fun `clawhub parses as ClawHub`() {
        val link = parseSkillLink("clawhub.ai/owner/my-skill")
        assertTrue(link is SkillLink.ClawHub)
        val c = link as SkillLink.ClawHub
        assertEquals("owner", c.owner)
        assertEquals("my-skill", c.slug)
    }

    @Test
    fun `clawhub with https prefix parses as ClawHub`() {
        val link = parseSkillLink("https://clawhub.ai/owner/my-skill")
        assertTrue(link is SkillLink.ClawHub)
        val c = link as SkillLink.ClawHub
        assertEquals("owner", c.owner)
        assertEquals("my-skill", c.slug)
    }

    @Test
    fun `pasted frontmatter parses as PastedContent`() {
        val content = "---\nname: My Skill\ndescription: A test\n---\n\n# Body"
        val link = parseSkillLink(content)
        assertTrue(link is SkillLink.PastedContent)
        assertEquals(content, (link as SkillLink.PastedContent).content)
    }

    @Test
    fun `plain http is rejected`() {
        assertTrue(parseSkillLink("http://example.com/skill") is SkillLink.Invalid)
        assertTrue(parseSkillLink("http://github.com/owner/repo") is SkillLink.Invalid)
    }

    @Test
    fun `garbage is rejected`() {
        assertTrue(parseSkillLink("not-a-link-at-all") is SkillLink.Invalid)
        assertTrue(parseSkillLink("") is SkillLink.Invalid)
        assertTrue(parseSkillLink("   ") is SkillLink.Invalid)
    }

    @Test
    fun `github with only owner is rejected`() {
        assertTrue(parseSkillLink("github.com/owner") is SkillLink.Invalid)
    }

    @Test
    fun `github shorthand owner-repo parses like the runtime`() {
        val repo = parseSkillLink("anthropics/skills")
        assertTrue(repo is SkillLink.GithubRepo)
        val folder = parseSkillLink("anthropics/skills/skills/pdf@v2") as SkillLink.GithubFile
        assertEquals("v2", folder.ref)
        assertEquals("skills/pdf", folder.path)
        assertEquals("HEAD", (parseSkillLink("o/r/skills/pdf") as SkillLink.GithubFile).ref)
        assertTrue(parseSkillLink("o/r/../x") is SkillLink.Invalid)
        assertTrue(parseSkillLink("skills.sh/o/r") is SkillLink.SkillsSh)
    }
}
