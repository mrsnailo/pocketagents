package com.pocketagents.ui.schedules

import android.content.Context
import android.os.Handler
import android.os.Looper
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import com.pocketagents.ui.BRIDGE_HOST
import com.pocketagents.ui.readBridgeConfig
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Everything the Schedules screen (and the Home inbox) needs. */
data class SchedulesState(
    val connected: Boolean = false,
    val schedules: List<Schedule> = emptyList(),
    val templates: List<ScheduleTemplate> = emptyList(),
    /** Latest runs of every schedule, newest first (Home inbox: results). */
    val recentRuns: List<ScheduleRun> = emptyList(),
    /** History per schedule, newest first, for schedules whose detail was opened. */
    val runsBySchedule: Map<String, List<ScheduleRun>> = emptyMap(),
    val error: String? = null,
)

/** What the editor submits. */
data class ScheduleDraft(
    val id: String? = null,
    val agentId: String,
    val title: String,
    val prompt: String,
    val timing: Timing,
    val notify: Boolean = true,
    val alwaysDeny: Boolean = false,
    val enabled: Boolean = true,
    val template: String? = null,
    /** R6 job fields. */
    val mode: JobMode = if (timing.repeat == Repeat.ONCE) JobMode.ONCE else JobMode.RECURRING,
    val delayMinutes: Int = 15,
    val notifyPolicy: NotifyPolicy = if (notify) NotifyPolicy.CHANGES else NotifyPolicy.NEVER,
    val maxRuns: Int? = null,
    val untilAt: Long? = null,
    val agentCanEnd: Boolean = false,
) {
    /** The mode the timing says: a one-time timing is a one-time job unless it keeps going. */
    val effectiveMode: JobMode get() = when {
        mode == JobMode.CONTINUOUS -> JobMode.CONTINUOUS
        timing.repeat == Repeat.ONCE -> JobMode.ONCE
        else -> JobMode.RECURRING
    }

    /** Why the draft cannot be saved, or null. */
    fun problem(now: Long = System.currentTimeMillis()): String? = when {
        agentId.isBlank() -> "Pick an agent"
        prompt.isBlank() -> "Say what the agent should do"
        prompt.length > 4_000 -> "The task is too long (4,000 characters at most)"
        effectiveMode == JobMode.ONCE && (timing.onceAt == null || timing.onceAt <= now) -> "Pick a time in the future"
        effectiveMode == JobMode.CONTINUOUS && delayMinutes < MIN_JOB_DELAY_MINUTES -> "Wait at least $MIN_JOB_DELAY_MINUTES minutes between runs"
        maxRuns != null && maxRuns < 1 -> "A job runs at least once"
        untilAt != null && untilAt <= now -> "Pick an end date in the future"
        else -> null
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id ?: UUID.randomUUID().toString())
        put("agentId", agentId)
        put("title", title.trim().ifBlank { prompt.trim().lineSequence().first().take(40) })
        put("prompt", prompt.trim())
        val recurring = if (timing.repeat == Repeat.ONCE) timing.copy(repeat = Repeat.DAILY) else timing
        put("mode", effectiveMode.wire)
        put("cronExpr", if (effectiveMode == JobMode.RECURRING) recurring.cronExpr() ?: JSONObject.NULL else JSONObject.NULL)
        put("runAt", if (effectiveMode == JobMode.ONCE) timing.onceAt else JSONObject.NULL)
        put("nextRun", if (effectiveMode == JobMode.ONCE) timing.onceAt else JSONObject.NULL)
        put("delayMs", if (effectiveMode == JobMode.CONTINUOUS) delayMinutes * 60_000L else JSONObject.NULL)
        put("enabled", enabled)
        put("notify", notifyPolicy != NotifyPolicy.NEVER)
        put("notifyPolicy", notifyPolicy.wire)
        put("maxRuns", if (effectiveMode == JobMode.ONCE) JSONObject.NULL else maxRuns ?: JSONObject.NULL)
        put("untilAt", if (effectiveMode == JobMode.ONCE) JSONObject.NULL else untilAt ?: JSONObject.NULL)
        put("agentCanEnd", effectiveMode != JobMode.ONCE && agentCanEnd)
        // Scheduled runs never pre-authorise: "ask me" or "always deny".
        put("wakePolicy", if (alwaysDeny) "auto_reject" else "wake_and_ask")
        put("preauthJson", JSONObject.NULL)
        put("template", template ?: JSONObject.NULL)
    }
}

/**
 * Bridge-backed schedules (R4). The runtime owns the schedules and their history; this mirrors
 * `schedule.sync`, `schedule.run` and `schedule.runs` into one [StateFlow].
 */
class SchedulesViewModel private constructor(
    private var transport: BridgeTransport?,
    private val context: Context?,
    private val onWake: () -> Unit,
) {
    private val _state = MutableStateFlow(SchedulesState())
    val state: StateFlow<SchedulesState> = _state.asStateFlow()

    private val io = Executors.newSingleThreadScheduledExecutor()
    private val pending = ArrayDeque<Pair<String, JSONObject>>()
    private var disposed = false
    private var reconnecting = false

    private fun onMain(block: () -> Unit) {
        val other = try { Looper.myLooper() != Looper.getMainLooper() } catch (_: Exception) { false }
        if (other) Handler(Looper.getMainLooper()).post(block) else block()
    }

    fun connect() {
        onWake()
        val existing = transport
        if (existing != null) {
            onMain { wire(existing); existing.connect() }
            return
        }
        io.execute {
            val (port, token) = readBridgeConfig(context)
            onMain {
                if (disposed) return@onMain
                val client = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                transport = client
                wire(client)
                client.connect()
            }
        }
    }

    fun disconnect() {
        disposed = true
        transport?.disconnect()
        transport = null
        io.shutdown()
    }

    private fun wire(client: BridgeTransport) {
        client.onReady = {
            onMain {
                _state.update { it.copy(connected = true, error = null) }
                client.send("schedule.sync", JSONObject())
                client.send("schedule.runs", JSONObject().put("limit", 20))
                flush()
            }
        }
        client.onMessage = { type, payload, _ -> onMain { handle(type, payload) } }
        client.onError = { _, message, _ -> onMain { _state.update { it.copy(error = message) } } }
        client.onDisconnected = {
            onMain {
                _state.update { it.copy(connected = false) }
                if (!disposed && !reconnecting && context != null) {
                    reconnecting = true
                    io.schedule({ onMain { reconnecting = false; if (!disposed) { transport = null; connect() } } }, 2, TimeUnit.SECONDS)
                }
            }
        }
    }

    fun handle(type: String, payload: JSONObject) {
        when (type) {
            "schedule.sync" -> _state.update {
                it.copy(
                    schedules = ScheduleJson.schedules(payload.optJSONArray("schedules")),
                    templates = payload.optJSONArray("templates")?.let(ScheduleJson::templates) ?: it.templates,
                )
            }
            "schedule.updated" -> if (payload.optBoolean("deleted", false)) {
                val id = payload.optString("id")
                _state.update { s -> s.copy(schedules = s.schedules.filterNot { it.id == id }, runsBySchedule = s.runsBySchedule - id) }
            } else {
                val updated = ScheduleJson.schedule(payload)
                if (updated.id.isNotBlank()) _state.update { s ->
                    s.copy(schedules = (s.schedules.filterNot { it.id == updated.id } + updated).sortedBy { it.nextRun })
                }
            }
            "schedule.runs" -> {
                val runs = ScheduleJson.runs(payload.optJSONArray("runs"))
                val scheduleId = payload.optString("scheduleId").takeIf { it.isNotBlank() && it != "null" }
                _state.update { s ->
                    if (scheduleId != null) s.copy(runsBySchedule = s.runsBySchedule + (scheduleId to runs))
                    else s.copy(recentRuns = runs)
                }
            }
            "schedule.run" -> {
                val run = ScheduleJson.run(payload)
                if (run.id.isBlank()) return
                _state.update { s ->
                    fun merge(list: List<ScheduleRun>) = (listOf(run) + list.filterNot { it.id == run.id }).sortedByDescending { it.startedAt }
                    s.copy(
                        recentRuns = merge(s.recentRuns).take(20),
                        runsBySchedule = s.runsBySchedule[run.scheduleId]?.let { s.runsBySchedule + (run.scheduleId to merge(it)) } ?: s.runsBySchedule,
                    )
                }
            }
            "error" -> _state.update { it.copy(error = payload.optString("message", "The runtime refused the change")) }
        }
    }

    /** History of one schedule (detail screen). */
    fun loadRuns(scheduleId: String) = send("schedule.runs", JSONObject().put("scheduleId", scheduleId).put("limit", 30))

    fun save(draft: ScheduleDraft) = send("schedule.update", JSONObject().put("action", if (draft.id == null) "create" else "update").put("schedule", draft.toJson()))

    fun setEnabled(id: String, enabled: Boolean) {
        _state.update { s -> s.copy(schedules = s.schedules.map { if (it.id == id) it.copy(enabled = enabled) else it }) }
        send("schedule.update", JSONObject().put("action", if (enabled) "resume" else "pause").put("id", id))
    }

    fun runNow(id: String) = send("schedule.update", JSONObject().put("action", "run_now").put("id", id))

    fun delete(id: String) {
        _state.update { s -> s.copy(schedules = s.schedules.filterNot { it.id == id }) }
        send("schedule.update", JSONObject().put("action", "delete").put("id", id))
    }

    private fun send(type: String, payload: JSONObject) {
        onMain {
            pending.addLast(type to payload)
            if (transport?.isConnected() != true) onWake()
            flush()
        }
    }

    private fun flush() {
        val client = transport ?: return
        while (client.isConnected() && pending.isNotEmpty()) {
            val (type, payload) = pending.removeFirst()
            client.send(type, payload)
        }
    }

    companion object {
        fun create(context: Context, onWake: () -> Unit = {}): SchedulesViewModel = SchedulesViewModel(null, context, onWake)
        fun createForTest(transport: BridgeTransport): SchedulesViewModel = SchedulesViewModel(transport, null) {}
    }
}
