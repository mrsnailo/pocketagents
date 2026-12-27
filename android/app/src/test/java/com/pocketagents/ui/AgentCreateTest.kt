package com.pocketagents.ui

import com.pocketagents.ui.nav.NavDestination
import com.pocketagents.ui.nav.NavEvent
import com.pocketagents.ui.nav.NavState
import com.pocketagents.ui.nav.NavTab
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentCreateTest {

    @Test
    fun `blank form is invalid with name required`() {
        val form = AgentCreateForm()
        assertFalse(form.isValid)
        assertEquals(AgentFormError.NAME_REQUIRED, form.nameError)
        assertEquals(AgentFormError.NAME_REQUIRED, form.copy(name = "   ").nameError)
    }

    @Test
    fun `name is trimmed and limited to 40 code points`() {
        assertTrue(AgentCreateForm(name = "  ${"a".repeat(40)}  ").isValid)
        assertEquals(AgentFormError.NAME_TOO_LONG, AgentCreateForm(name = "a".repeat(41)).nameError)
        // Emoji are surrogate pairs in UTF-16 but count once, like the runtime.
        assertTrue(AgentCreateForm(name = "🤖".repeat(40)).isValid)
        assertFalse(AgentCreateForm(name = "🤖".repeat(41)).isValid)
    }

    @Test
    fun `description and instructions limits block submission`() {
        val base = AgentCreateForm(name = "Writer")
        assertEquals(AgentFormError.DESCRIPTION_TOO_LONG, base.copy(description = "d".repeat(AGENT_DESCRIPTION_MAX + 1)).descriptionError)
        assertFalse(base.copy(description = "d".repeat(AGENT_DESCRIPTION_MAX + 1)).isValid)
        assertEquals(AgentFormError.INSTRUCTIONS_TOO_LONG, base.copy(instructions = "i".repeat(AGENT_INSTRUCTIONS_MAX + 1)).instructionsError)
        assertTrue(base.copy(description = "d".repeat(AGENT_DESCRIPTION_MAX)).isValid)
    }

    @Test
    fun `payload trims fields and omits blanks so the runtime applies defaults`() {
        val payload = AgentCreateForm(name = "  Writer ", description = "  ", instructions = " ", avatarStyle = "shapes", avatarSeed = "seed")
            .toPayload()
        assertEquals("Writer", payload.getString("name"))
        assertFalse(payload.has("description"))
        assertFalse(payload.has("instructions"))
        assertFalse(payload.has("configJson"))
        assertEquals("@fast", payload.getString("modelGroup"))
        assertEquals("ask_first", payload.getString("approvalMode"))
        assertEquals("shapes", payload.getJSONObject("avatar").getString("style"))
        assertEquals("seed", payload.getJSONObject("avatar").getString("seed"))
    }

    @Test
    fun `payload carries group, asking mode and pinned model`() {
        val payload = AgentCreateForm(
            name = "Pro", description = " Deep work ", instructions = " Think. ", modelGroup = "@reasoning",
            pinnedModel = PinnedModel("opencode", "m-1"), approvalMode = "plan_only",
        ).toPayload()
        assertEquals("Deep work", payload.getString("description"))
        assertEquals("Think.", payload.getString("instructions"))
        assertEquals("@reasoning", payload.getString("modelGroup"))
        assertEquals("plan_only", payload.getString("approvalMode"))
        val model = JSONObject(payload.getString("configJson")).getJSONObject("model")
        assertEquals("opencode", model.getString("provider"))
        assertEquals("m-1", model.getString("model"))
    }

    @Test
    fun `parses created success and failure frames`() {
        val ok = AgentFrames.parseCreated(JSONObject("""
            {"ok":true,"requestId":"r1","agent":{"id":"agent-x","name":"X","description":"d","instructions":"i",
             "configJson":"{\"modelGroup\":\"@fast\"}","approvalMode":"plan_only","enabled":true,"createdAt":1,"updatedAt":1}}
        """.trimIndent()))
        assertTrue(ok is AgentMutationResult.Created)
        ok as AgentMutationResult.Created
        assertEquals("r1", ok.requestId)
        assertEquals("agent-x", ok.agent.id)
        assertEquals("plan_only", ok.agent.approvalMode)

        val taken = AgentFrames.parseCreated(JSONObject("""{"ok":false,"requestId":"r2","reason":"NAME_TAKEN"}"""))
        assertEquals(AgentMutationResult.Failed("r2", "NAME_TAKEN"), taken)
        assertEquals(AgentFormError.NAME_TAKEN, AgentFrames.fieldError("NAME_TAKEN"))
        assertNull(AgentFrames.fieldError("PROJECT_NOT_FOUND"))

        // ok without an agent is not a success.
        assertEquals(AgentMutationResult.Failed("r3", "UNKNOWN"), AgentFrames.parseCreated(JSONObject("""{"ok":true,"requestId":"r3"}""")))
    }

    @Test
    fun `parses deleted frames`() {
        assertEquals(AgentMutationResult.Deleted("r1", "agent-x"),
            AgentFrames.parseDeleted(JSONObject("""{"ok":true,"requestId":"r1","agentId":"agent-x","deletedSessions":2}""")))
        assertEquals(AgentMutationResult.Failed("r2", "LAST_AGENT"),
            AgentFrames.parseDeleted(JSONObject("""{"ok":false,"requestId":"r2","agentId":"agent-x","reason":"LAST_AGENT"}""")))
    }

    @Test
    fun `mutation state settles only its own request`() {
        val pending = AgentMutationState(pendingRequestId = "mine")
        assertTrue(pending.inFlight)
        val agent = AgentItem("agent-x", "X", "", "", "{}", "ask_first", true)
        assertNull(pending.settle(AgentMutationResult.Created("other-client", agent)))
        assertNull(pending.settle(AgentMutationResult.Created("", agent)))
        assertNull(AgentMutationState().settle(AgentMutationResult.Created("", agent)))
        assertEquals(AgentMutationState(createdAgentId = "agent-x"), pending.settle(AgentMutationResult.Created("mine", agent)))
        assertEquals(AgentMutationState(deletedAgentId = "agent-x"), pending.settle(AgentMutationResult.Deleted("mine", "agent-x")))
        val failed = pending.settle(AgentMutationResult.Failed("mine", "NAME_TAKEN"))!!
        assertFalse(failed.inFlight)
        assertEquals("NAME_TAKEN", failed.failureReason)
    }

    @Test
    fun `create agent destination is pushed from Home and pops back to it`() {
        val state = NavState().reduce(NavEvent.Push(NavDestination.CreateAgent()))
        assertEquals(NavDestination.CreateAgent(NavTab.Agents), state.current)
        assertEquals(NavTab.Agents, state.selectedTab)
        assertTrue(NavDestination.isPushed(state.current))
        assertEquals(NavDestination.Agents, state.reduce(NavEvent.Pop).current)
    }
}
