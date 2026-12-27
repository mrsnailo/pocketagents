package com.pocketagents.ui

import org.json.JSONObject

/** Limits shared with the runtime's `agents.create` validator (runtime/src/agents/manage.ts). */
const val AGENT_NAME_MAX = 40
const val AGENT_DESCRIPTION_MAX = 200
const val AGENT_INSTRUCTIONS_MAX = 20_000

/** Field-level problems the form can show inline. Runtime reasons map onto the same set. */
enum class AgentFormError { NAME_REQUIRED, NAME_TOO_LONG, NAME_TAKEN, DESCRIPTION_TOO_LONG, INSTRUCTIONS_TOO_LONG }

private fun String.codePointLength(): Int = codePointCount(0, length)

/**
 * The "new agent" form. Pure Kotlin — no Android framework, JVM-testable.
 *
 * Client validation mirrors the runtime so Create is disabled until the runtime
 * would accept the request; uniqueness can only be known by the runtime, which
 * returns NAME_TAKEN (see [AgentFrames.parseCreated]).
 */
data class AgentCreateForm(
    val name: String = "",
    val description: String = "",
    val instructions: String = "",
    val avatarStyle: String = DEFAULT_AVATAR_STYLE,
    val avatarSeed: String = "",
    val modelGroup: String = "@fast",
    val pinnedModel: PinnedModel? = null,
    val approvalMode: String = "ask_first",
) {
    val nameError: AgentFormError?
        get() = when {
            name.isBlank() -> AgentFormError.NAME_REQUIRED
            name.trim().codePointLength() > AGENT_NAME_MAX -> AgentFormError.NAME_TOO_LONG
            else -> null
        }

    val descriptionError: AgentFormError?
        get() = if (description.trim().codePointLength() > AGENT_DESCRIPTION_MAX) AgentFormError.DESCRIPTION_TOO_LONG else null

    val instructionsError: AgentFormError?
        get() = if (instructions.trim().codePointLength() > AGENT_INSTRUCTIONS_MAX) AgentFormError.INSTRUCTIONS_TOO_LONG else null

    val isValid: Boolean
        get() = nameError == null && descriptionError == null && instructionsError == null

    /** The `agents.create` payload. Blank instructions let the runtime apply its safe default. */
    fun toPayload(): JSONObject = JSONObject().apply {
        put("name", name.trim())
        description.trim().takeIf { it.isNotEmpty() }?.let { put("description", it) }
        instructions.trim().takeIf { it.isNotEmpty() }?.let { put("instructions", it) }
        put("modelGroup", modelGroup)
        put("approvalMode", approvalMode)
        put("avatar", JSONObject().apply {
            put("style", avatarStyle)
            avatarSeed.trim().takeIf { it.isNotEmpty() }?.let { put("seed", it.take(64)) }
        })
        pinnedModel?.let { put("configJson", JSONObject().put("model", it.toJson()).toString()) }
    }
}

/** Outcome of a create/delete request, correlated by the request envelope id. */
sealed class AgentMutationResult {
    abstract val requestId: String
    data class Created(override val requestId: String, val agent: AgentItem) : AgentMutationResult()
    data class Deleted(override val requestId: String, val agentId: String) : AgentMutationResult()
    data class Failed(override val requestId: String, val reason: String) : AgentMutationResult()
}

object AgentFrames {
    fun parseAgent(o: JSONObject): AgentItem = AgentItem(
        id = o.optString("id", ""),
        name = o.optString("name", ""),
        description = o.optString("description", ""),
        instructions = o.optString("instructions", ""),
        configJson = o.optString("configJson", "{}"),
        approvalMode = o.optString("approvalMode", "ask_first"),
        enabled = o.optBoolean("enabled", true),
    )

    /** Parse `agents.created`; a success without a usable agent is treated as a failure. */
    fun parseCreated(payload: JSONObject): AgentMutationResult {
        val requestId = payload.optString("requestId", "")
        val agent = payload.optJSONObject("agent")?.let(::parseAgent)
        return if (payload.optBoolean("ok", false) && agent != null && agent.id.isNotBlank()) {
            AgentMutationResult.Created(requestId, agent)
        } else {
            AgentMutationResult.Failed(requestId, payload.optString("reason", "").ifBlank { "UNKNOWN" })
        }
    }

    fun parseDeleted(payload: JSONObject): AgentMutationResult {
        val requestId = payload.optString("requestId", "")
        val agentId = payload.optString("agentId", "")
        return if (payload.optBoolean("ok", false) && agentId.isNotBlank()) {
            AgentMutationResult.Deleted(requestId, agentId)
        } else {
            AgentMutationResult.Failed(requestId, payload.optString("reason", "").ifBlank { "UNKNOWN" })
        }
    }

    /** Runtime reasons that belong to a specific form field. */
    fun fieldError(reason: String): AgentFormError? = when (reason) {
        "NAME_REQUIRED" -> AgentFormError.NAME_REQUIRED
        "NAME_TOO_LONG" -> AgentFormError.NAME_TOO_LONG
        "NAME_TAKEN" -> AgentFormError.NAME_TAKEN
        "DESCRIPTION_TOO_LONG" -> AgentFormError.DESCRIPTION_TOO_LONG
        "INSTRUCTIONS_TOO_LONG" -> AgentFormError.INSTRUCTIONS_TOO_LONG
        else -> null
    }
}

/** Create/delete progress exposed by [AgentViewModel]. */
data class AgentMutationState(
    val pendingRequestId: String? = null,
    /** Set once the runtime confirms the agent created by this screen. */
    val createdAgentId: String? = null,
    /** Set once the runtime confirms this screen's delete. */
    val deletedAgentId: String? = null,
    /** Runtime reason code for the last failed request (e.g. NAME_TAKEN, LAST_AGENT, NOT_CONNECTED, TIMEOUT). */
    val failureReason: String? = null,
) {
    val inFlight: Boolean get() = pendingRequestId != null

    /**
     * Settle the pending request with a (broadcast) result. Returns null when the
     * result belongs to another client or request, leaving this state untouched.
     */
    fun settle(result: AgentMutationResult): AgentMutationState? {
        if (result.requestId.isBlank() || result.requestId != pendingRequestId) return null
        return when (result) {
            is AgentMutationResult.Created -> AgentMutationState(createdAgentId = result.agent.id)
            is AgentMutationResult.Deleted -> AgentMutationState(deletedAgentId = result.agentId)
            is AgentMutationResult.Failed -> AgentMutationState(failureReason = result.reason)
        }
    }
}
