package com.pocketagents.ui.schedules

import android.app.AlarmManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.pocketagents.R
import com.pocketagents.ui.AgentAvatarBadge
import com.pocketagents.ui.AgentItem
import com.pocketagents.ui.avatarFor
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonGroup
import com.pocketagents.ui.components.PaButtonGroupOption
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaFilterChip
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem
import com.pocketagents.ui.components.PaSwitchItem
import com.pocketagents.ui.components.SectionHeader
import com.pocketagents.ui.theme.PaIconSize
import java.util.Calendar
import java.util.TimeZone

/**
 * Jobs (R4 schedules, R6 job modes): work an agent does by itself — once at a time, on a
 * timetable, or continuously (again a delay after each run ends). Each run is a headless turn in
 * the job's own chat; its result arrives as an "Agent replied" notification. List → detail
 * (history, Run now) → editor, as in the prototype. Route names keep "schedule".
 */
@Composable
fun SchedulesRoute(
    state: SchedulesState,
    agents: List<AgentItem>,
    onBack: () -> Unit,
    onSave: (ScheduleDraft) -> Unit,
    onSetEnabled: (String, Boolean) -> Unit,
    onRunNow: (String) -> Unit,
    onDelete: (String) -> Unit,
    onLoadRuns: (String) -> Unit,
    onOpenChat: (projectId: String, agentId: String, sessionId: String) -> Unit,
    defaultAgentId: String?,
    /** Open the editor on this draft at first (previews and screenshot tests). */
    initialEditor: ScheduleDraft? = null,
) {
    var openId by rememberSaveable { mutableStateOf<String?>(null) }
    var editor by remember { mutableStateOf(initialEditor) }
    val names = agents.associate { it.id to it.name }
    val open = state.schedules.firstOrNull { it.id == openId }
    when {
        editor != null -> {
            BackHandler { editor = null }
            ScheduleEditor(
                initial = editor!!,
                agents = agents,
                onCancel = { editor = null },
                onSave = { draft -> onSave(draft); openId = draft.id ?: openId; editor = null },
                onDelete = { id -> onDelete(id); editor = null; openId = null },
            )
        }
        open != null -> {
            BackHandler { openId = null }
            LaunchedEffect(open.id) { onLoadRuns(open.id) }
            ScheduleDetail(
                schedule = open,
                agentName = names[open.agentId] ?: open.agentId,
                runs = state.runsBySchedule[open.id].orEmpty(),
                onBack = { openId = null },
                onEdit = { editor = draftOf(open) },
                onRunNow = { onRunNow(open.id) },
                onOpenChat = { open.sessionId?.let { onOpenChat(open.projectId, open.agentId, it) } },
            )
        }
        else -> SchedulesList(
            state = state,
            names = names,
            onBack = onBack,
            onOpen = { openId = it },
            onSetEnabled = onSetEnabled,
            onNew = { template ->
                val agent = defaultAgentId?.takeIf { id -> agents.any { it.id == id } } ?: agents.firstOrNull()?.id.orEmpty()
                editor = template?.let { t ->
                    ScheduleDraft(agentId = agent, title = t.title, prompt = t.prompt, timing = Timing.of(t.cronExpr, null), notify = t.notify, template = t.id)
                } ?: ScheduleDraft(agentId = agent, title = "", prompt = "", timing = Timing(Repeat.DAILY, 9, 0), agentCanEnd = true)
            },
        )
    }
}

private fun draftOf(s: Schedule) = ScheduleDraft(
    id = s.id, agentId = s.agentId, title = s.title.orEmpty(), prompt = s.prompt.orEmpty(),
    timing = Timing.of(s.cronExpr, s.runAt), notify = s.notify, alwaysDeny = s.alwaysDeny,
    enabled = s.enabled || (s.mode == JobMode.ONCE), template = s.template,
    mode = s.mode, delayMinutes = ((s.delayMs ?: 15 * 60_000L) / 60_000L).toInt(), notifyPolicy = s.notifyPolicy,
    maxRuns = s.maxRuns, untilAt = s.untilAt, agentCanEnd = s.agentCanEnd,
)

@Composable
private fun PushedScreen(title: String, onBack: () -> Unit, actions: @Composable () -> Unit = {}, content: @Composable ColumnScope.() -> Unit) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Normal, maxLines = 1) },
                navigationIcon = {
                    IconButton(onClick = onBack) { Icon(painterResource(R.drawable.ms_arrow_back), contentDescription = "Back") }
                },
                actions = { actions() },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
            )
        },
        containerColor = MaterialTheme.colorScheme.background,
    ) { inner ->
        Column(
            modifier = Modifier.fillMaxSize().padding(inner).padding(horizontal = 16.dp).verticalScroll(rememberScrollState()),
            content = content,
        )
    }
}

@Composable
private fun SchedulesList(
    state: SchedulesState,
    names: Map<String, String>,
    onBack: () -> Unit,
    onOpen: (String) -> Unit,
    onSetEnabled: (String, Boolean) -> Unit,
    onNew: (ScheduleTemplate?) -> Unit,
) {
    PushedScreen(
        title = "Jobs",
        onBack = onBack,
        actions = { IconButton(onClick = { onNew(null) }) { Icon(painterResource(R.drawable.ms_add), contentDescription = "New job") } },
    ) {
        BackgroundAccessCards()
        if (state.schedules.isEmpty()) {
            Text(
                "No jobs yet. A job is work an agent does by itself, once, on a timetable or again and again, and it tells you what it found.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(vertical = 12.dp),
            )
        } else {
            PaListGroup {
                state.schedules.forEachIndexed { i, s ->
                    val last = state.recentRuns.firstOrNull { it.scheduleId == s.id }?.status ?: s.lastStatus?.takeIf { it != "due" && it != "manual" }
                    PaListItem(
                        headline = s.displayName,
                        supporting = "${names[s.agentId] ?: s.agentId} · ${ScheduleText.cadenceOf(s)}",
                        meta = ScheduleText.nextLine(s) + (last?.let { " · last: ${ScheduleText.runStatus(it).lowercase()}" } ?: ""),
                        index = i,
                        count = state.schedules.size,
                        leading = { AgentAvatarBadge(avatarFor(s.agentId), 40.dp) },
                        trailing = {
                            Switch(
                                checked = s.enabled,
                                onCheckedChange = { onSetEnabled(s.id, it) },
                                modifier = Modifier.semantics { contentDescription = "${s.displayName} on" },
                            )
                        },
                        onClick = { onOpen(s.id) },
                    )
                }
            }
        }
        Spacer(Modifier.height(16.dp))
        SectionHeader("Start from a template")
        val templates = state.templates
        PaListGroup {
            templates.forEachIndexed { i, t ->
                PaListItem(
                    headline = t.title,
                    supporting = t.description,
                    index = i,
                    count = templates.size + 1,
                    leading = { Icon(painterResource(R.drawable.ms_wb_sunny), contentDescription = null, modifier = Modifier.size(PaIconSize.Standard)) },
                    onClick = { onNew(t) },
                )
            }
            PaListItem(
                headline = "Blank job",
                supporting = "Your own task and timing",
                index = templates.size,
                count = templates.size + 1,
                leading = { Icon(painterResource(R.drawable.ms_event_repeat), contentDescription = null, modifier = Modifier.size(PaIconSize.Standard)) },
                onClick = { onNew(null) },
            )
        }
        Spacer(Modifier.height(16.dp))
        BackgroundLimits()
        Spacer(Modifier.height(24.dp))
    }
}

/** What the phone allows: battery optimisation and exact alarms, re-checked when the screen resumes. */
@Composable
private fun BackgroundAccessCards() {
    val context = LocalContext.current
    var check by remember { mutableIntStateOf(0) }
    val owner = LocalLifecycleOwner.current
    DisposableEffect(owner) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) check++ }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer) }
    }
    val unrestricted = remember(check) { BackgroundAccess.ignoresBatteryOptimizations(context) }
    val exact = remember(check) { BackgroundAccess.canScheduleExactAlarms(context) }
    if (!unrestricted) {
        AccessCard(
            title = "Let jobs run on time",
            text = "Android delays background work to save battery. Allow PocketAgents to run in the background so jobs start when they should.",
            action = "Allow",
            onAction = { BackgroundAccess.requestIgnoreBatteryOptimizations(context) },
        )
    }
    if (!exact) {
        AccessCard(
            title = "Allow exact alarms",
            text = "Without it, Android may start a job several minutes late.",
            action = "Allow",
            onAction = { BackgroundAccess.requestExactAlarms(context) },
        )
    }
}

@Composable
private fun AccessCard(title: String, text: String, action: String, onAction: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceContainer,
        modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(painterResource(R.drawable.ms_battery_alert), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline))
                Spacer(Modifier.size(8.dp))
                Text(title, style = MaterialTheme.typography.titleSmall)
            }
            Spacer(Modifier.height(4.dp))
            Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Spacer(Modifier.height(12.dp))
            PaButton(label = action, onClick = onAction)
        }
    }
}

@Composable
private fun BackgroundLimits() {
    SectionHeader("How background runs work")
    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerLow, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            LimitLine("Runs start within a few minutes of their time. While the phone sleeps (Doze), Android may let an app wake only about once every 9 minutes.")
            LimitLine("A keep-going job waits at least $MIN_JOB_DELAY_MINUTES minutes after each run ends. On a sleeping phone, waits under about 15 minutes often stretch to 15 minutes or more.")
            LimitLine("A run never changes anything on its own: a change asks you in a notification and is denied if you do not answer in time.")
            LimitLine("Some phones close background apps on their own. If runs are missed, allow PocketAgents in the phone's battery settings.")
        }
    }
}

@Composable
private fun LimitLine(text: String) {
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Icon(painterResource(R.drawable.ms_info), contentDescription = null, modifier = Modifier.size(PaIconSize.Inline).padding(top = 2.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun ScheduleDetail(
    schedule: Schedule,
    agentName: String,
    runs: List<ScheduleRun>,
    onBack: () -> Unit,
    onEdit: () -> Unit,
    onRunNow: () -> Unit,
    onOpenChat: () -> Unit,
) {
    PushedScreen(
        title = schedule.displayName,
        onBack = onBack,
        actions = { IconButton(onClick = onEdit) { Icon(painterResource(R.drawable.ms_edit), contentDescription = "Edit job") } },
    ) {
        Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainer, modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp)) {
                Text("Task", style = MaterialTheme.typography.titleSmall)
                Spacer(Modifier.height(4.dp))
                Text(
                    schedule.prompt ?: "No task yet. Edit the job and say what the agent should do.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Spacer(Modifier.height(12.dp))
        val rows = if (schedule.createdBy != null) 6 else 5
        PaListGroup {
            PaListItem(headline = agentName, supporting = "Agent", index = 0, count = rows, leading = { AgentAvatarBadge(avatarFor(schedule.agentId), 40.dp) })
            PaListItem(
                headline = ScheduleText.cadenceOf(schedule),
                supporting = ScheduleText.nextLine(schedule) + if (schedule.runCount > 0 && schedule.enabled) " · ${schedule.runCount} run${if (schedule.runCount == 1) "" else "s"} so far" else "",
                index = 1, count = rows,
                leading = { Icon(painterResource(R.drawable.ms_event_repeat), contentDescription = null) },
            )
            PaListItem(headline = ScheduleText.stops(schedule), supporting = "Stops", index = 2, count = rows,
                leading = { Icon(painterResource(R.drawable.ms_stop), contentDescription = null) })
            PaListItem(
                headline = ScheduleText.notifyText(schedule.notifyPolicy),
                supporting = "Tells you. Failures always notify",
                index = 3, count = rows,
                leading = { Icon(painterResource(if (schedule.notifyPolicy == NotifyPolicy.NEVER) R.drawable.ms_notifications_off else R.drawable.ms_notifications), contentDescription = null) },
            )
            val minutes = ((schedule.approvalWindowMs ?: 15 * 60_000L) / 60_000L).coerceAtLeast(1)
            PaListItem(
                headline = if (schedule.alwaysDeny) "Changes are denied" else "Changes ask you first",
                supporting = if (schedule.alwaysDeny) "Nothing is changed in this schedule's runs" else "Denied after $minutes minutes without an answer",
                index = 4, count = rows,
                leading = { Icon(painterResource(R.drawable.ms_front_hand), contentDescription = null) },
            )
            if (schedule.createdBy != null) {
                PaListItem(
                    headline = "Made by ${agentName.takeIf { schedule.createdBy == schedule.agentId } ?: "an agent"}",
                    supporting = "You approved it. Undo in Settings › Changes made by agents",
                    index = 5, count = rows,
                    leading = { Icon(painterResource(R.drawable.ms_build), contentDescription = null) },
                )
            }
        }
        Spacer(Modifier.height(16.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PaButton(
                label = "Run now",
                onClick = onRunNow,
                enabled = !schedule.prompt.isNullOrBlank() && runs.none { it.running },
                leadingIcon = { Icon(painterResource(R.drawable.ms_play_arrow), contentDescription = null, modifier = Modifier.size(PaIconSize.Button)) },
            )
            if (schedule.sessionId != null) PaButton(label = "Open chat", onClick = onOpenChat, kind = PaButtonKind.TONAL)
        }
        Spacer(Modifier.height(16.dp))
        SectionHeader("History")
        if (runs.isEmpty()) {
            Text("No runs yet.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else {
            PaListGroup {
                runs.forEachIndexed { i, r ->
                    PaListItem(
                        headline = "${ScheduleText.runStatus(r.status)} · ${ScheduleText.dateTime(r.startedAt)}${if (r.trigger == "manual") " · run now" else ""}",
                        supporting = r.summary ?: if (r.approvalsDenied > 0) "${r.approvalsDenied} change${if (r.approvalsDenied == 1) "" else "s"} denied" else null,
                        index = i,
                        count = runs.size,
                        leading = { Icon(painterResource(runIcon(r.status)), contentDescription = null) },
                        onClick = if (r.sessionId != null && schedule.sessionId != null) onOpenChat else null,
                    )
                }
            }
        }
        Spacer(Modifier.height(24.dp))
    }
}

private fun runIcon(status: String): Int = when (status) {
    "completed" -> R.drawable.ms_check_circle
    "silent" -> R.drawable.ms_do_not_disturb_on
    "failed" -> R.drawable.ms_error
    "skipped" -> R.drawable.ms_skip_next
    "running" -> R.drawable.ms_schedule
    else -> R.drawable.ms_info
}

@Composable
private fun ScheduleEditor(
    initial: ScheduleDraft,
    agents: List<AgentItem>,
    onCancel: () -> Unit,
    onSave: (ScheduleDraft) -> Unit,
    onDelete: (String) -> Unit,
) {
    var draft by remember(initial) { mutableStateOf(initial) }
    var problem by remember { mutableStateOf<String?>(null) }
    var pickTime by remember { mutableStateOf(false) }
    var pickDate by remember { mutableStateOf(false) }
    var pickOnceTime by remember { mutableStateOf(false) }
    var pickUntil by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    PushedScreen(
        title = if (initial.id == null) "New job" else "Edit job",
        onBack = onCancel,
        actions = {
            TextButton(onClick = {
                val p = draft.problem()
                if (p != null) problem = p else onSave(draft.copy(id = draft.id ?: java.util.UUID.randomUUID().toString()))
            }) { Text("Save") }
        },
    ) {
        OutlinedTextField(
            value = draft.title,
            onValueChange = { draft = draft.copy(title = it.take(80)) },
            label = { Text("Name") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = draft.prompt,
            onValueChange = { draft = draft.copy(prompt = it.take(4_000)); problem = null },
            label = { Text("What should the agent do?") },
            minLines = 4,
            modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp),
        )
        SectionHeader("Agent", modifier = Modifier.padding(top = 12.dp))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            agents.filter { it.enabled }.forEach { a ->
                PaFilterChip(label = a.name, selected = draft.agentId == a.id, onClick = { draft = draft.copy(agentId = a.id) })
            }
        }
        SectionHeader("How it runs", modifier = Modifier.padding(top = 12.dp))
        PaButtonGroup(
            options = listOf(PaButtonGroupOption("ONCE", "At a time"), PaButtonGroupOption("RECURRING", "Recurring"), PaButtonGroupOption("CONTINUOUS", "Keep going")),
            selectedId = draft.mode.name,
            onSelect = { id ->
                val mode = JobMode.valueOf(id)
                val repeat = when {
                    mode == JobMode.ONCE -> Repeat.ONCE
                    draft.timing.repeat == Repeat.ONCE -> Repeat.DAILY
                    else -> draft.timing.repeat
                }
                draft = draft.copy(mode = mode, timing = draft.timing.copy(repeat = repeat, onceAt = if (mode == JobMode.ONCE) draft.timing.onceAt ?: defaultOnce() else draft.timing.onceAt))
                problem = null
            },
        )
        Spacer(Modifier.height(8.dp))
        val t = draft.timing
        when (draft.mode) {
            JobMode.ONCE -> PaButton(label = t.onceAt?.let { ScheduleText.dateTime(it) } ?: "Pick a time", onClick = { pickDate = true }, kind = PaButtonKind.TONAL)
            JobMode.RECURRING -> {
                PaButtonGroup(
                    options = listOf(PaButtonGroupOption("DAILY", "Every day"), PaButtonGroupOption("WEEKDAYS", "Weekdays"), PaButtonGroupOption("HOURLY", "Hourly")),
                    selectedId = t.repeat.name,
                    onSelect = { id -> draft = draft.copy(timing = draft.timing.copy(repeat = Repeat.valueOf(id))) },
                )
                Spacer(Modifier.height(8.dp))
                when (t.repeat) {
                    Repeat.HOURLY -> Text(
                        if (t.minute == 0) "At the start of every hour" else "At :%02d past every hour".format(t.minute),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    Repeat.CUSTOM -> Text("Custom timetable: ${t.cron}", style = MaterialTheme.typography.bodyMedium)
                    else -> PaButton(label = "%02d:%02d".format(t.hour, t.minute), onClick = { pickTime = true }, kind = PaButtonKind.TONAL)
                }
            }
            JobMode.CONTINUOUS -> {
                NumberField(
                    value = draft.delayMinutes,
                    label = "Wait after each run (minutes)",
                    onValue = { draft = draft.copy(delayMinutes = it ?: 0); problem = null },
                )
                Text(
                    "The next run starts this long after the previous one ends, never on top of it. At least $MIN_JOB_DELAY_MINUTES minutes; on a sleeping phone, waits under about 15 minutes often stretch.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 6.dp),
                )
            }
        }
        if (draft.mode != JobMode.ONCE) {
            SectionHeader("Stops", modifier = Modifier.padding(top = 12.dp))
            PaListGroup {
                PaSwitchItem(
                    headline = "When the agent says the goal is reached",
                    supporting = "The agent ends its answer with JOB_DONE",
                    checked = draft.agentCanEnd,
                    onToggle = { draft = draft.copy(agentCanEnd = it) },
                    index = 0, count = 1,
                )
            }
            Spacer(Modifier.height(8.dp))
            NumberField(
                value = draft.maxRuns,
                label = "After this many runs (empty: no limit)",
                onValue = { draft = draft.copy(maxRuns = it?.takeIf { n -> n > 0 }); problem = null },
            )
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                PaButton(
                    label = draft.untilAt?.let { "Until ${ScheduleText.dateTime(it)}" } ?: "Add an end date",
                    onClick = { pickUntil = true },
                    kind = PaButtonKind.TONAL,
                )
                if (draft.untilAt != null) PaButton(label = "No end date", onClick = { draft = draft.copy(untilAt = null) }, kind = PaButtonKind.TEXT)
            }
        }
        SectionHeader("Tell me", modifier = Modifier.padding(top = 12.dp))
        PaButtonGroup(
            options = listOf(PaButtonGroupOption("ALWAYS", "Every run"), PaButtonGroupOption("CHANGES", "When something changed"), PaButtonGroupOption("NEVER", "Only failures")),
            selectedId = draft.notifyPolicy.name,
            onSelect = { id -> val p = NotifyPolicy.valueOf(id); draft = draft.copy(notifyPolicy = p, notify = p != NotifyPolicy.NEVER) },
        )
        Text(
            "Failures always notify." + if (draft.notifyPolicy == NotifyPolicy.CHANGES) " The agent finishes quietly when a check finds nothing new." else "",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(top = 6.dp),
        )
        SectionHeader("Changes that need approval", modifier = Modifier.padding(top = 12.dp))
        PaButtonGroup(
            options = listOf(PaButtonGroupOption("ask", "Ask me"), PaButtonGroupOption("deny", "Always deny")),
            selectedId = if (draft.alwaysDeny) "deny" else "ask",
            onSelect = { draft = draft.copy(alwaysDeny = it == "deny") },
        )
        Text(
            if (draft.alwaysDeny) "The agent is told changes are not allowed in this schedule's runs."
            else "You get a notification with Approve and Reject. No answer within 15 minutes means denied.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(top = 6.dp),
        )
        problem?.let {
            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 12.dp))
        }
        if (initial.id != null) {
            Spacer(Modifier.height(20.dp))
            PaButton(
                label = "Delete job",
                onClick = { confirmDelete = true },
                kind = PaButtonKind.DANGER_OUTLINED,
                leadingIcon = { Icon(painterResource(R.drawable.ms_delete), contentDescription = null, modifier = Modifier.size(PaIconSize.Button)) },
            )
        }
        Spacer(Modifier.height(24.dp))
    }
    if (pickTime) {
        val state = rememberTimePickerState(initialHour = draft.timing.hour, initialMinute = draft.timing.minute, is24Hour = true)
        AlertDialog(
            onDismissRequest = { pickTime = false },
            confirmButton = { TextButton(onClick = { draft = draft.copy(timing = draft.timing.copy(hour = state.hour, minute = state.minute)); pickTime = false }) { Text("OK") } },
            dismissButton = { TextButton(onClick = { pickTime = false }) { Text("Cancel") } },
            text = { TimePicker(state = state) },
        )
    }
    if (pickDate) {
        val start = draft.timing.onceAt ?: defaultOnce()
        val dateState = rememberDatePickerState(initialSelectedDateMillis = utcMidnightOf(start))
        DatePickerDialog(
            onDismissRequest = { pickDate = false },
            confirmButton = {
                TextButton(onClick = {
                    val day = dateState.selectedDateMillis
                    if (day != null) draft = draft.copy(timing = draft.timing.copy(onceAt = combine(day, start)))
                    pickDate = false
                    pickOnceTime = true
                }) { Text("Next") }
            },
            dismissButton = { TextButton(onClick = { pickDate = false }) { Text("Cancel") } },
        ) { DatePicker(state = dateState) }
    }
    if (pickOnceTime) {
        val c = Calendar.getInstance().apply { timeInMillis = draft.timing.onceAt ?: defaultOnce() }
        val state = rememberTimePickerState(initialHour = c.get(Calendar.HOUR_OF_DAY), initialMinute = c.get(Calendar.MINUTE), is24Hour = true)
        AlertDialog(
            onDismissRequest = { pickOnceTime = false },
            confirmButton = {
                TextButton(onClick = {
                    c.set(Calendar.HOUR_OF_DAY, state.hour); c.set(Calendar.MINUTE, state.minute); c.set(Calendar.SECOND, 0); c.set(Calendar.MILLISECOND, 0)
                    draft = draft.copy(timing = draft.timing.copy(onceAt = c.timeInMillis))
                    pickOnceTime = false
                }) { Text("OK") }
            },
            dismissButton = { TextButton(onClick = { pickOnceTime = false }) { Text("Cancel") } },
            text = { TimePicker(state = state) },
        )
    }
    if (pickUntil) {
        val untilState = rememberDatePickerState(initialSelectedDateMillis = utcMidnightOf(draft.untilAt ?: defaultOnce()))
        DatePickerDialog(
            onDismissRequest = { pickUntil = false },
            confirmButton = {
                TextButton(onClick = {
                    // The end of the chosen day, local time.
                    untilState.selectedDateMillis?.let { day -> draft = draft.copy(untilAt = combine(day, endOfDay())) }
                    pickUntil = false
                }) { Text("OK") }
            },
            dismissButton = { TextButton(onClick = { pickUntil = false }) { Text("Cancel") } },
        ) { DatePicker(state = untilState) }
    }
    if (confirmDelete && initial.id != null) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Delete this job?") },
            text = { Text("Its history goes too. The chat it wrote to stays.") },
            confirmButton = { TextButton(onClick = { confirmDelete = false; onDelete(initial.id) }) { Text("Delete", color = MaterialTheme.colorScheme.error) } },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
        )
    }
}

/** A whole number field; empty means null. */
@Composable
private fun NumberField(value: Int?, label: String, onValue: (Int?) -> Unit) {
    var text by remember { mutableStateOf(value?.toString().orEmpty()) }
    OutlinedTextField(
        value = text,
        onValueChange = { v ->
            val digits = v.filter(Char::isDigit).take(5)
            text = digits
            onValue(digits.toIntOrNull())
        },
        label = { Text(label) },
        singleLine = true,
        keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Number),
        modifier = Modifier.fillMaxWidth(),
    )
}

/** 23:59 today, as a time-of-day source for an end date. */
private fun endOfDay(): Long = Calendar.getInstance().apply { set(Calendar.HOUR_OF_DAY, 23); set(Calendar.MINUTE, 59) }.timeInMillis

/** Next full hour from now. */
private fun defaultOnce(): Long = Calendar.getInstance().apply {
    add(Calendar.HOUR_OF_DAY, 1); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0)
}.timeInMillis

/** The DatePicker works in UTC midnights. */
private fun utcMidnightOf(local: Long): Long {
    val c = Calendar.getInstance().apply { timeInMillis = local }
    return Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply {
        clear(); set(c.get(Calendar.YEAR), c.get(Calendar.MONTH), c.get(Calendar.DAY_OF_MONTH))
    }.timeInMillis
}

/** Local date of [utcDay] with the time of day of [timeFrom]. */
private fun combine(utcDay: Long, timeFrom: Long): Long {
    val d = Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply { timeInMillis = utcDay }
    val t = Calendar.getInstance().apply { timeInMillis = timeFrom }
    return Calendar.getInstance().apply {
        clear()
        set(d.get(Calendar.YEAR), d.get(Calendar.MONTH), d.get(Calendar.DAY_OF_MONTH), t.get(Calendar.HOUR_OF_DAY), t.get(Calendar.MINUTE))
    }.timeInMillis
}

/** Battery optimisation and exact-alarm access (R4). */
object BackgroundAccess {
    fun ignoresBatteryOptimizations(context: Context): Boolean =
        context.getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(context.packageName) ?: true

    fun canScheduleExactAlarms(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.S || context.getSystemService(AlarmManager::class.java)?.canScheduleExactAlarms() != false

    fun requestIgnoreBatteryOptimizations(context: Context) {
        val direct = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
        if (!launch(context, direct)) launch(context, Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
    }

    fun requestExactAlarms(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            launch(context, Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${context.packageName}")))
        }
    }

    private fun launch(context: Context, intent: Intent): Boolean = try {
        context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true
    } catch (_: Exception) {
        false
    }
}
