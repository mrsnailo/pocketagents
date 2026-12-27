package com.pocketagents.ui

/** Immutable snapshot of an agent's persisted configuration. */
data class AgentSnapshot(
    val id: String,
    val name: String,
    val instructions: String,
    val configJson: String,
    val attachedSkillIds: Set<String> = emptySet(),
    val attachedMcpServerIds: Set<String> = emptySet(),
    val description: String = "",
)

/** Mutable editing state, derived from the snapshot when the editor opens. */
data class AgentEditing(
    val name: String,
    val instructions: String,
    val configJson: String,
    val attachedSkillIds: Set<String> = emptySet(),
    val attachedMcpServerIds: Set<String> = emptySet(),
    val description: String = "",
)

/**
 * The draft: snapshot + current editing state, with dirty detection and a minimal
 * save plan. Pure Kotlin — no Android framework, JVM-testable.
 *
 * Save sends one [AgentUpdate] plus attach/detach diffs. Changes committed from
 * Settings while a draft is open are folded into both snapshot and editing via
 * [foldIn], so they don't count as unsaved.
 */
data class AgentDraft(
    val snapshot: AgentSnapshot,
    val editing: AgentEditing,
) {
    val dirty: Boolean
        get() = editing.name != snapshot.name
            || editing.description != snapshot.description
            || editing.instructions != snapshot.instructions
            || editing.configJson != snapshot.configJson
            || editing.attachedSkillIds != snapshot.attachedSkillIds
            || editing.attachedMcpServerIds != snapshot.attachedMcpServerIds

    /** Apply a change committed from Settings (e.g. installing a skill via +LINK). */
    fun foldIn(patch: AgentPatch): AgentDraft {
        val mergedSkills = (editing.attachedSkillIds + patch.addedSkillIds) - patch.removedSkillIds
        val mergedMcp = (editing.attachedMcpServerIds + patch.addedMcpServerIds) - patch.removedMcpServerIds
        val snapSkills = (snapshot.attachedSkillIds + patch.addedSkillIds) - patch.removedSkillIds
        val snapMcp = (snapshot.attachedMcpServerIds + patch.addedMcpServerIds) - patch.removedMcpServerIds
        return copy(
            snapshot = snapshot.copy(
                name = patch.name ?: snapshot.name,
                instructions = patch.instructions ?: snapshot.instructions,
                configJson = patch.configJson ?: snapshot.configJson,
                attachedSkillIds = snapSkills,
                attachedMcpServerIds = snapMcp,
            ),
            editing = editing.copy(
                name = patch.name ?: editing.name,
                instructions = patch.instructions ?: editing.instructions,
                configJson = patch.configJson ?: editing.configJson,
                attachedSkillIds = mergedSkills,
                attachedMcpServerIds = mergedMcp,
            ),
        )
    }

    /** Minimal save plan: one agents.update plus attach/detach diffs. */
    fun savePlan(): AgentSavePlan = AgentSavePlan(
        update = if (dirty) {
            AgentUpdate(
                agentId = snapshot.id,
                name = editing.name.takeIf { it != snapshot.name },
                description = editing.description.takeIf { it != snapshot.description },
                instructions = editing.instructions.takeIf { it != snapshot.instructions },
                configJson = editing.configJson.takeIf { it != snapshot.configJson },
            )
        } else null,
        attachSkills = editing.attachedSkillIds - snapshot.attachedSkillIds,
        detachSkills = snapshot.attachedSkillIds - editing.attachedSkillIds,
        attachMcpServers = editing.attachedMcpServerIds - snapshot.attachedMcpServerIds,
        detachMcpServers = snapshot.attachedMcpServerIds - editing.attachedMcpServerIds,
    )
}

/** A change committed from Settings while a draft is open. */
data class AgentPatch(
    val name: String? = null,
    val instructions: String? = null,
    val configJson: String? = null,
    val addedSkillIds: Set<String> = emptySet(),
    val removedSkillIds: Set<String> = emptySet(),
    val addedMcpServerIds: Set<String> = emptySet(),
    val removedMcpServerIds: Set<String> = emptySet(),
)

/** The single agents.update payload for a save. */
data class AgentUpdate(
    val agentId: String,
    val name: String?,
    val instructions: String?,
    val configJson: String?,
    val description: String? = null,
)

/** Minimal save plan produced by [AgentDraft.savePlan]. */
data class AgentSavePlan(
    val update: AgentUpdate?,
    val attachSkills: Set<String> = emptySet(),
    val detachSkills: Set<String> = emptySet(),
    val attachMcpServers: Set<String> = emptySet(),
    val detachMcpServers: Set<String> = emptySet(),
) {
    val hasChanges: Boolean
        get() = update != null || attachSkills.isNotEmpty() || detachSkills.isNotEmpty() || attachMcpServers.isNotEmpty() || detachMcpServers.isNotEmpty()
}
