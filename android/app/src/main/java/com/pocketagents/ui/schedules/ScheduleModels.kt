package com.pocketagents.ui.schedules

import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar

/**
 * R4 background agents: schedules, their runs and templates as the runtime reports them
 * (`schedule.sync`, `schedule.run`, `schedule.runs`). Pure data and parsing, so the Schedules
 * screen and the Home inbox (R5) read the same models.
 */
data class Schedule(
    val id: String,
    val projectId: String,
    val agentId: String,
    val title: String?,
    val prompt: String?,
    val cronExpr: String?,
    val runAt: Long?,
    val nextRun: Long,
    val enabled: Boolean,
    val notify: Boolean,
    val wakePolicy: String,
    val approvalWindowMs: Long?,
    val template: String?,
    val sessionId: String?,
    val lastRunAt: Long?,
    val lastStatus: String?,
    /** R6 job fields. */
    val mode: JobMode = if (cronExpr.isNullOrBlank()) JobMode.ONCE else JobMode.RECURRING,
    val delayMs: Long? = null,
    val notifyPolicy: NotifyPolicy = if (notify) NotifyPolicy.CHANGES else NotifyPolicy.NEVER,
    val maxRuns: Int? = null,
    val untilAt: Long? = null,
    val runCount: Int = 0,
    val endedReason: String? = null,
    val agentCanEnd: Boolean = false,
    /** Agent that created the job through self-setup; null when the owner did. */
    val createdBy: String? = null,
) {
    /** Name shown for the schedule: its title, else the start of its task. */
    val displayName: String
        get() = title?.takeIf { it.isNotBlank() }
            ?: prompt?.trim()?.lineSequence()?.firstOrNull()?.take(40)?.takeIf { it.isNotBlank() }
            ?: "Schedule"

    /** Changes that need approval are denied without asking. */
    val alwaysDeny: Boolean get() = wakePolicy == "auto_reject"
}

/** One firing of a schedule. */
data class ScheduleRun(
    val id: String,
    val scheduleId: String,
    val sessionId: String?,
    val agentId: String,
    val trigger: String,
    val status: String,
    val summary: String?,
    val errorCode: String?,
    val approvalsAsked: Int,
    val approvalsDenied: Int,
    val notified: Boolean,
    val startedAt: Long,
    val finishedAt: Long?,
) {
    val running: Boolean get() = status == "running"
}

data class ScheduleTemplate(
    val id: String,
    val title: String,
    val description: String,
    val prompt: String,
    val cronExpr: String,
    val notify: Boolean,
)

object ScheduleJson {
    private fun JSONObject.str(key: String): String? =
        if (isNull(key)) null else optString(key).takeIf { it.isNotEmpty() }

    private fun JSONObject.long(key: String): Long? = if (has(key) && !isNull(key)) optLong(key) else null

    fun schedule(o: JSONObject): Schedule = Schedule(
        mode = JobMode.of(o.str("mode")) ?: if (o.str("cronExpr").isNullOrBlank()) JobMode.ONCE else JobMode.RECURRING,
        delayMs = o.long("delayMs"),
        notifyPolicy = NotifyPolicy.of(o.str("notifyPolicy")) ?: if (o.optBoolean("notify", true)) NotifyPolicy.CHANGES else NotifyPolicy.NEVER,
        maxRuns = o.long("maxRuns")?.toInt(),
        untilAt = o.long("untilAt"),
        runCount = o.optInt("runCount", 0),
        endedReason = o.str("endedReason"),
        agentCanEnd = o.optBoolean("agentCanEnd", false),
        createdBy = o.str("createdBy"),
        id = o.optString("id"),
        projectId = o.optString("projectId"),
        agentId = o.optString("agentId"),
        title = o.str("title"),
        prompt = o.str("prompt"),
        cronExpr = o.str("cronExpr"),
        runAt = o.long("runAt"),
        nextRun = o.optLong("nextRun", 0L),
        enabled = o.optBoolean("enabled", true),
        notify = o.optBoolean("notify", true),
        wakePolicy = o.optString("wakePolicy", "wake_and_ask"),
        approvalWindowMs = o.long("approvalWindowMs"),
        template = o.str("template"),
        sessionId = o.str("sessionId"),
        lastRunAt = o.long("lastRunAt"),
        lastStatus = o.str("lastStatus"),
    )

    fun run(o: JSONObject): ScheduleRun = ScheduleRun(
        id = o.optString("id"),
        scheduleId = o.optString("scheduleId"),
        sessionId = o.str("sessionId"),
        agentId = o.optString("agentId"),
        trigger = o.optString("trigger", "alarm"),
        status = o.optString("status"),
        summary = o.str("summary"),
        errorCode = o.str("errorCode"),
        approvalsAsked = o.optInt("approvalsAsked", 0),
        approvalsDenied = o.optInt("approvalsDenied", 0),
        notified = o.optBoolean("notified", false),
        startedAt = o.optLong("startedAt", 0L),
        finishedAt = o.long("finishedAt"),
    )

    fun template(o: JSONObject): ScheduleTemplate = ScheduleTemplate(
        id = o.optString("id"),
        title = o.optString("title"),
        description = o.optString("description"),
        prompt = o.optString("prompt"),
        cronExpr = o.optString("cronExpr"),
        notify = o.optBoolean("notify", true),
    )

    fun schedules(arr: JSONArray?): List<Schedule> =
        (0 until (arr?.length() ?: 0)).mapNotNull { arr?.optJSONObject(it)?.let(::schedule) }.filter { it.id.isNotBlank() }

    fun runs(arr: JSONArray?): List<ScheduleRun> =
        (0 until (arr?.length() ?: 0)).mapNotNull { arr?.optJSONObject(it)?.let(::run) }.filter { it.id.isNotBlank() }

    fun templates(arr: JSONArray?): List<ScheduleTemplate> =
        (0 until (arr?.length() ?: 0)).mapNotNull { arr?.optJSONObject(it)?.let(::template) }.filter { it.id.isNotBlank() }
}

/** R6: how a job runs. */
enum class JobMode(val wire: String) {
    ONCE("once"), RECURRING("recurring"), CONTINUOUS("continuous");
    companion object { fun of(wire: String?): JobMode? = entries.firstOrNull { it.wire == wire } }
}

/** R6: when a run tells the owner. Failures always notify. */
enum class NotifyPolicy(val wire: String) {
    ALWAYS("always"), CHANGES("changes"), NEVER("never");
    companion object { fun of(wire: String?): NotifyPolicy? = entries.firstOrNull { it.wire == wire } }
}

/** R6: shortest wait between runs of a keep-going job (the runtime refuses less). */
const val MIN_JOB_DELAY_MINUTES = 5

/** The repeat choices the editor offers; anything else is kept as a custom cron expression. */
enum class Repeat { DAILY, WEEKDAYS, HOURLY, ONCE, CUSTOM }

/** When a schedule runs, in the editor's terms. */
data class Timing(val repeat: Repeat, val hour: Int = 9, val minute: Int = 0, val onceAt: Long? = null, val cron: String? = null) {
    /** Cron expression for the runtime (local time), or null for a one-time run. */
    fun cronExpr(): String? = when (repeat) {
        Repeat.DAILY -> "$minute $hour * * *"
        Repeat.WEEKDAYS -> "$minute $hour * * 1-5"
        Repeat.HOURLY -> "$minute * * * *"
        Repeat.ONCE -> null
        Repeat.CUSTOM -> cron
    }

    companion object {
        private val DAILY = Regex("""^(\d{1,2}) (\d{1,2}) \* \* \*$""")
        private val WEEKDAYS = Regex("""^(\d{1,2}) (\d{1,2}) \* \* 1-5$""")
        private val HOURLY = Regex("""^(\d{1,2}) \* \* \* \*$""")

        fun of(cronExpr: String?, runAt: Long?): Timing {
            val cron = cronExpr?.trim()?.replace(Regex("\\s+"), " ")
            if (cron.isNullOrEmpty()) return Timing(Repeat.ONCE, onceAt = runAt)
            DAILY.matchEntire(cron)?.let { return Timing(Repeat.DAILY, it.groupValues[2].toInt(), it.groupValues[1].toInt()) }
            WEEKDAYS.matchEntire(cron)?.let { return Timing(Repeat.WEEKDAYS, it.groupValues[2].toInt(), it.groupValues[1].toInt()) }
            HOURLY.matchEntire(cron)?.let { return Timing(Repeat.HOURLY, minute = it.groupValues[1].toInt()) }
            return Timing(Repeat.CUSTOM, cron = cron)
        }
    }
}

object ScheduleText {
    private fun hm(hour: Int, minute: Int) = "%02d:%02d".format(hour, minute)

    /** "Every day 07:30", "Weekdays 09:00", "Every hour at :15", "Once, 14 Nov 10:00". */
    fun cadence(timing: Timing): String = when (timing.repeat) {
        Repeat.DAILY -> "Every day ${hm(timing.hour, timing.minute)}"
        Repeat.WEEKDAYS -> "Weekdays ${hm(timing.hour, timing.minute)}"
        Repeat.HOURLY -> if (timing.minute == 0) "Every hour" else "Every hour at :%02d".format(timing.minute)
        Repeat.ONCE -> timing.onceAt?.let { "Once, ${dateTime(it)}" } ?: "Once"
        Repeat.CUSTOM -> interval(timing.cron) ?: "Custom (${timing.cron})"
    }

    private val EVERY_MINUTES = Regex("^\\*/(\\d+) \\* \\* \\* \\*$")
    private val EVERY_HOURS = Regex("^\\d{1,2} \\*/(\\d+) \\* \\* \\*$")

    /** "Every 10 minutes" / "Every 2 hours" for the interval timetables agents propose (R6). */
    fun interval(cron: String?): String? {
        val c = cron?.trim()?.replace(Regex("\\s+"), " ") ?: return null
        EVERY_MINUTES.matchEntire(c)?.let { return "Every ${it.groupValues[1]} minutes" }
        EVERY_HOURS.matchEntire(c)?.let { return "Every ${it.groupValues[1]} hours" }
        return null
    }

    fun dateTime(millis: Long, now: Long = System.currentTimeMillis()): String {
        val c = Calendar.getInstance().apply { timeInMillis = millis }
        val today = Calendar.getInstance().apply { timeInMillis = now }
        val time = hm(c.get(Calendar.HOUR_OF_DAY), c.get(Calendar.MINUTE))
        val dayDiff = dayIndex(c) - dayIndex(today)
        return when (dayDiff) {
            0L -> "today $time"
            1L -> "tomorrow $time"
            -1L -> "yesterday $time"
            else -> java.text.SimpleDateFormat("d MMM HH:mm", java.util.Locale.getDefault()).format(java.util.Date(millis))
        }
    }

    /** Local calendar day number, so "tomorrow" works across month and year ends. */
    private fun dayIndex(c: Calendar): Long =
        Math.floorDiv(c.timeInMillis + c.get(Calendar.ZONE_OFFSET) + c.get(Calendar.DST_OFFSET), 86_400_000L)

    /** Status word for a run (LEDs always carry a word). */
    fun runStatus(status: String): String = when (status) {
        "completed" -> "Done"
        "silent" -> "Nothing to report"
        "failed" -> "Failed"
        "stopped" -> "Stopped"
        "paused" -> "Paused"
        "skipped" -> "Skipped"
        "running" -> "Running"
        else -> status.replaceFirstChar { it.uppercase() }
    }

    fun nextLine(s: Schedule, now: Long = System.currentTimeMillis()): String = when {
        !s.enabled && s.endedReason == "done" -> "Finished: the agent reached the goal"
        !s.enabled && s.endedReason == "max_runs" -> "Finished after ${s.runCount} run${if (s.runCount == 1) "" else "s"}"
        !s.enabled && s.endedReason == "until" -> "Finished: end date passed"
        !s.enabled && s.endedReason == "stopped" -> "Stopped"
        !s.enabled && s.runAt != null && s.cronExpr == null && s.mode == JobMode.ONCE && s.lastRunAt != null -> "Done"
        !s.enabled -> "Paused"
        s.mode == JobMode.CONTINUOUS && s.lastStatus == "running" -> "Running now"
        else -> "Next ${dateTime(s.nextRun, now)}"
    }

    /** "Keep going: 15 min after each run", or the timetable. */
    fun cadenceOf(s: Schedule): String = if (s.mode == JobMode.CONTINUOUS) keepGoing(((s.delayMs ?: 0L) / 60_000L).toInt()) else cadence(Timing.of(s.cronExpr, s.runAt))

    fun keepGoing(minutes: Int): String =
        "Keep going: ${if (minutes >= 120 && minutes % 60 == 0) "${minutes / 60} hours" else "$minutes min"} after each run"

    /** How a job stops, in words. */
    fun stops(s: Schedule): String {
        if (s.mode == JobMode.ONCE) return "After its one run"
        val parts = buildList {
            if (s.agentCanEnd) add("when the agent says the goal is reached")
            s.maxRuns?.let { add("after $it run${if (it == 1) "" else "s"}") }
            s.untilAt?.let { add("on ${dateTime(it)}") }
        }
        return if (parts.isEmpty()) "Only when you turn it off" else parts.joinToString(", or ").replaceFirstChar { it.uppercase() }
    }

    fun notifyText(p: NotifyPolicy): String = when (p) {
        NotifyPolicy.ALWAYS -> "After every run"
        NotifyPolicy.CHANGES -> "When something changed or needs you"
        NotifyPolicy.NEVER -> "Only when a run fails"
    }
}
