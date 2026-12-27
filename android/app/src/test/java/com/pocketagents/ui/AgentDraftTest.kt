package com.pocketagents.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentDraftTest {

    private fun draft(
        id: String = "agent-1",
        name: String = "Name",
        instructions: String = "Instructions",
        configJson: String = "{}",
        skills: Set<String> = emptySet(),
        mcp: Set<String> = emptySet(),
    ): AgentDraft = AgentDraft(
        snapshot = AgentSnapshot(id, name, instructions, configJson, skills, mcp),
        editing = AgentEditing(name, instructions, configJson, skills, mcp),
    )

    @Test
    fun `empty draft is not dirty and has no save plan`() {
        val d = draft()
        assertFalse(d.dirty)
        val plan = d.savePlan()
        assertFalse(plan.hasChanges)
        assertNull(plan.update)
        assertTrue(plan.attachSkills.isEmpty())
        assertTrue(plan.detachSkills.isEmpty())
        assertTrue(plan.attachMcpServers.isEmpty())
        assertTrue(plan.detachMcpServers.isEmpty())
    }

    @Test
    fun `changed name marks dirty and produces an update`() {
        val d = draft().copy(editing = draft().editing.copy(name = "Renamed"))
        assertTrue(d.dirty)
        val plan = d.savePlan()
        assertNotNull(plan.update)
        assertEquals("agent-1", plan.update!!.agentId)
        assertEquals("Renamed", plan.update!!.name)
        assertNull(plan.update!!.instructions)
        assertNull(plan.update!!.configJson)
    }

    @Test
    fun `changed instructions marks dirty and produces an update`() {
        val d = draft().copy(editing = draft().editing.copy(instructions = "New instructions"))
        assertTrue(d.dirty)
        val plan = d.savePlan()
        assertNotNull(plan.update)
        assertEquals("New instructions", plan.update!!.instructions)
        assertNull(plan.update!!.name)
        assertNull(plan.update!!.configJson)
    }

    @Test
    fun `changed configJson marks dirty and produces an update`() {
        val d = draft().copy(editing = draft().editing.copy(configJson = "{\"modelGroup\":\"@pro\"}"))
        assertTrue(d.dirty)
        val plan = d.savePlan()
        assertNotNull(plan.update)
        assertEquals("{\"modelGroup\":\"@pro\"}", plan.update!!.configJson)
        assertNull(plan.update!!.name)
        assertNull(plan.update!!.instructions)
    }

    @Test
    fun `multiple field changes all appear in the save plan`() {
        val d = AgentDraft(
            snapshot = AgentSnapshot("a", "n", "i", "{}"),
            editing = AgentEditing("n2", "i2", "{\"x\":1}"),
        )
        assertTrue(d.dirty)
        val plan = d.savePlan()
        assertNotNull(plan.update)
        assertEquals("n2", plan.update!!.name)
        assertEquals("i2", plan.update!!.instructions)
        assertEquals("{\"x\":1}", plan.update!!.configJson)
    }

    @Test
    fun `attaching a skill marks dirty and lists it in attachSkills`() {
        val d = draft(skills = setOf("s1")).copy(editing = draft(skills = setOf("s1")).editing.copy(attachedSkillIds = setOf("s1", "s2")))
        assertTrue(d.dirty)
        val plan = d.savePlan()
        assertEquals(setOf("s2"), plan.attachSkills)
        assertTrue(plan.detachSkills.isEmpty())
    }

    @Test
    fun `detaching a skill marks dirty and lists it in detachSkills`() {
        val d = draft(skills = setOf("s1", "s2")).copy(editing = draft(skills = setOf("s1", "s2")).editing.copy(attachedSkillIds = setOf("s1")))
        assertTrue(d.dirty)
        val plan = d.savePlan()
        assertEquals(setOf("s2"), plan.detachSkills)
        assertTrue(plan.attachSkills.isEmpty())
    }

    @Test
    fun `attaching an mcp server marks dirty and lists it in attachMcpServers`() {
        val d = draft(mcp = setOf("m1")).copy(editing = draft(mcp = setOf("m1")).editing.copy(attachedMcpServerIds = setOf("m1", "m2")))
        assertTrue(d.dirty)
        val plan = d.savePlan()
        assertEquals(setOf("m2"), plan.attachMcpServers)
        assertTrue(plan.detachMcpServers.isEmpty())
    }

    @Test
    fun `detaching an mcp server marks dirty and lists it in detachMcpServers`() {
        val d = draft(mcp = setOf("m1", "m2")).copy(editing = draft(mcp = setOf("m1", "m2")).editing.copy(attachedMcpServerIds = setOf("m1")))
        assertTrue(d.dirty)
        val plan = d.savePlan()
        assertEquals(setOf("m2"), plan.detachMcpServers)
        assertTrue(plan.attachMcpServers.isEmpty())
    }

    @Test
    fun `all four capability diffs coexist in one save plan`() {
        val base = draft(
            skills = setOf("s1"),
            mcp = setOf("m1"),
        )
        val d = AgentDraft(
            snapshot = base.snapshot,
            editing = base.editing.copy(
                name = "new name",
                attachedSkillIds = setOf("s1", "s3"),
                attachedMcpServerIds = emptySet(),
            ),
        )
        val plan = d.savePlan()
        assertNotNull(plan.update)
        assertEquals("new name", plan.update!!.name)
        assertEquals(setOf("s3"), plan.attachSkills)
        assertTrue(plan.detachSkills.isEmpty())
        assertTrue(plan.attachMcpServers.isEmpty())
        assertEquals(setOf("m1"), plan.detachMcpServers)
    }

    @Test
    fun `foldIn name updates both snapshot and editing and clears dirtiness for that field`() {
        val d = draft(name = "Old").foldIn(AgentPatch(name = "New"))
        assertFalse(d.dirty)
        assertEquals("New", d.snapshot.name)
        assertEquals("New", d.editing.name)
    }

    @Test
    fun `foldIn skill add removes the skill from the unsaved diff`() {
        val base = draft(skills = setOf("s1"))
        val editingAfterAttach = base.editing.copy(attachedSkillIds = setOf("s1", "s2"))
        val d = AgentDraft(snapshot = base.snapshot, editing = editingAfterAttach).foldIn(AgentPatch(addedSkillIds = setOf("s2")))
        assertFalse(d.dirty)
        assertEquals(setOf("s1", "s2"), d.snapshot.attachedSkillIds)
        assertEquals(setOf("s1", "s2"), d.editing.attachedSkillIds)
        val plan = d.savePlan()
        assertFalse(plan.hasChanges)
    }

    @Test
    fun `foldIn with an empty patch changes nothing`() {
        val d = draft(name = "Old").foldIn(AgentPatch())
        assertEquals("Old", d.snapshot.name)
        assertEquals("Old", d.editing.name)
        assertFalse(d.dirty)
    }

    @Test
    fun `re-editing a folded-in field becomes dirty again`() {
        val d = draft(name = "Old").foldIn(AgentPatch(name = "New"))
        assertFalse(d.dirty)
        val redited = d.copy(editing = d.editing.copy(name = "Newer"))
        assertTrue(redited.dirty)
        assertEquals("Newer", redited.savePlan().update!!.name)
    }

    @Test
    fun `foldIn add and remove skills nets correctly`() {
        val base = draft(skills = setOf("s1", "s2"))
        val d = base.foldIn(AgentPatch(addedSkillIds = setOf("s3"), removedSkillIds = setOf("s2")))
        assertEquals(setOf("s1", "s3"), d.snapshot.attachedSkillIds)
        assertEquals(setOf("s1", "s3"), d.editing.attachedSkillIds)
        assertFalse(d.dirty)
    }

    @Test
    fun `foldIn configJson is preserved across snapshot and editing`() {
        val d = draft(configJson = "{}").foldIn(AgentPatch(configJson = "{\"group\":\"@pro\"}"))
        assertEquals("{\"group\":\"@pro\"}", d.snapshot.configJson)
        assertEquals("{\"group\":\"@pro\"}", d.editing.configJson)
        assertFalse(d.dirty)
    }

    @Test
    fun `foldIn instructions updates snapshot but unrelated fields stay`() {
        val d = draft(name = "Keep", instructions = "Old").foldIn(AgentPatch(instructions = "New"))
        assertEquals("Keep", d.snapshot.name)
        assertEquals("New", d.snapshot.instructions)
        assertFalse(d.dirty)
    }

    @Test
    fun `changed description marks dirty and saves only the description`() {
        val d = draft().copy(editing = draft().editing.copy(description = "Reviews PRs"))
        assertTrue(d.dirty)
        val update = d.savePlan().update
        assertNotNull(update)
        assertEquals("Reviews PRs", update!!.description)
        assertNull(update.name)
        assertNull(update.instructions)
        assertNull(update.configJson)
    }
}
