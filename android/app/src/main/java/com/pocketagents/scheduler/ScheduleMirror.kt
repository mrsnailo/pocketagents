package com.pocketagents.scheduler

/**
 * Mirror of a runtime-owned schedule, kept in the supervisor's Room store.
 *
 * Fields mirror the runtime `schedules` table subset needed for alarm registration
 * and the Jobs screen CRUD UI.
 */
data class ScheduleMirror(
    val id: String,
    val projectId: String,
    val agentId: String,
    val nextRun: Long,
    val enabled: Boolean,
    val wakePolicy: String = "wake_and_ask",
    val cronExpr: String? = null,
    val runAt: Long? = null,
)
