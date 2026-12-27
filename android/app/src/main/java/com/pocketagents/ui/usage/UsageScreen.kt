package com.pocketagents.ui.usage

import androidx.activity.compose.rememberLauncherForActivityResult
import com.pocketagents.ui.theme.PaIconSize
import com.pocketagents.ui.theme.PaType
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.pocketagents.R
import com.pocketagents.ui.AgentAvatarBadge
import com.pocketagents.ui.avatarFor
import com.pocketagents.ui.components.PaButtonGroup
import com.pocketagents.ui.components.PaButtonGroupOption
import com.pocketagents.ui.nav.NavState
import com.pocketagents.ui.theme.JetBrainsMonoFamily
import com.pocketagents.ui.theme.LocalPaColors
import com.pocketagents.ui.theme.RobotoFlexFamily
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun UsageRoute(
    navState: NavState,
    onBack: () -> Unit,
    initialSegment: UsageSegment = UsageSegment.WEEK,
    initialAgentFilter: String? = null,
    projectId: String = "default",
    onOpenChat: (String, String) -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val vm = remember(context, initialSegment, initialAgentFilter, projectId) {
        UsageViewModel.create(context.applicationContext, initialSegment, initialAgentFilter, projectId)
    }
    var state by remember(vm) { mutableStateOf(vm.uiState) }
    DisposableEffect(vm, lifecycleOwner) {
        vm.observeState { state = it }
        vm.connect()
        onDispose { vm.disconnect() }
    }
    val scope = rememberCoroutineScope()
    var exportRows by remember { mutableStateOf<List<ActivityRow>>(emptyList()) }
    var exportError by remember { mutableStateOf<String?>(null) }
    val export = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/csv")) { uri ->
        if (uri != null) scope.launch {
            val rows = exportRows
            val result = withContext(Dispatchers.IO) { runCatching {
                context.contentResolver.openOutputStream(uri)?.bufferedWriter()?.use { writer ->
                    writer.appendLine("time,agent,model,provider,tokens_in,tokens_out,cost_usd,status")
                    rows.forEach { row -> writer.appendLine(listOf(row.timeAgo, row.agentName, row.model, row.provider,
                        row.tokensIn.toString(), row.tokensOut.toString(), row.costUsd.toString(), if (row.ok) "ok" else "failed")
                        .joinToString(",") { "\"${it.replace("\"", "\"\"")}\"" }) }
                } ?: error("Unable to create CSV")
            } }
            exportError = result.exceptionOrNull()?.message
        }
    }
    exportError?.let { message -> AlertDialog(onDismissRequest = { exportError = null },
        title = { Text("Export failed") }, text = { Text(message) },
        confirmButton = { TextButton(onClick = { exportError = null }) { Text("Close") } }) }
    UsageScreen(state, onBack, vm::setSegment, vm::setAgentFilter, vm::setModelFilter,
        vm::setProviderFilter, vm::setTrendMode, vm::setBreakdownMode, vm::loadMoreActivity,
        vm::setBudget, vm::showRunDetail, vm::dismissRunDetail, vm::toggleFilterSheet,
        { exportRows = state.activityRows.toList(); export.launch("usage-loaded-activity.csv") }, { vm.setAgentFilter(state.agentFilter) }, onOpenChat)
}

@OptIn(ExperimentalMaterial3Api::class, androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
fun UsageScreen(
    uiState: UsageUiState,
    onBack: () -> Unit,
    onSegmentChange: (UsageSegment) -> Unit,
    onAgentFilterChange: (String?) -> Unit,
    onModelFilterChange: (String?) -> Unit,
    onProviderFilterChange: (String?) -> Unit,
    onTrendModeChange: (TrendMode) -> Unit,
    onBreakdownModeChange: (BreakdownMode) -> Unit,
    onLoadMore: () -> Unit,
    onBudgetChange: (String, Long) -> Unit,
    onRunDetailClick: (ActivityRow) -> Unit,
    onDismissRunDetail: () -> Unit,
    onToggleFilterSheet: () -> Unit,
    onExportCsv: () -> Unit,
    onRefresh: () -> Unit,
    onOpenChat: (String, String) -> Unit = { _, _ -> },
) {
    var filterKind by rememberSaveable { mutableStateOf("Agent") }
    var showLimits by rememberSaveable { mutableStateOf(false) }
    val listState = rememberLazyListState()
    val supportingPane = LocalConfiguration.current.screenWidthDp >= 600
    val estimated = uiState.kpiMetrics.firstOrNull()?.value?.startsWith("~") == true
    Scaffold(containerColor = MaterialTheme.colorScheme.surface, topBar = {
        TopAppBar(title = { Text("Usage") }, navigationIcon = {
            IconButton(onClick = onBack) { Icon(painterResource(R.drawable.ms_arrow_back), "Back") }
        }, actions = {
            IconButton(onClick = onExportCsv) {
                Icon(painterResource(R.drawable.ms_download), "Export CSV", tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        })
    }) { padding ->
        Row(Modifier.fillMaxSize().padding(padding)) {
        LazyColumn(state = listState, modifier = Modifier.weight(1f).fillMaxHeight(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp)) {
            item("range") {
                ModeButtons(UsageSegment.entries.map { it.label }, uiState.segment.ordinal) {
                    onSegmentChange(UsageSegment.entries[it])
                }
            }
            item("filters") {
                Row(Modifier.fillMaxWidth().padding(top = 12.dp).horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("Agent" to uiState.agentFilter?.let { uiState.agentOptions[it] ?: it },
                        "Model" to uiState.modelFilter,
                        "Provider" to uiState.providerFilter?.let(::providerName)).forEach { (kind, value) ->
                        DropChip(label = value ?: kind, on = value != null) { filterKind = kind; onToggleFilterSheet() }
                    }
                    if (uiState.agentFilter != null || uiState.modelFilter != null || uiState.providerFilter != null) {
                        DropChip(label = "Clear", on = false, leading = R.drawable.ms_close, dropdown = false) {
                            onAgentFilterChange(null); onModelFilterChange(null); onProviderFilterChange(null)
                        }
                    }
                }
            }
            if (!uiState.connected) item("connection") {
                Text(if (uiState.kpiMetrics.isEmpty()) "Starting your agents…" else "Disconnected · showing last loaded usage",
                    Modifier.padding(top = 12.dp, start = 4.dp), style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            uiState.error?.let { error -> item("error") {
                Row(Modifier.fillMaxWidth().padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(if (error == "USAGE_CURSOR_INVALID") "Activity changed while loading. Reload usage to try again." else error,
                        Modifier.weight(1f).padding(start = 4.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = onRefresh) { Text("Retry") }
                }
            } }
            if (uiState.isLoading) item("loading") { LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 12.dp)) }
            item("kpis") { KpiGrid(uiState.kpiMetrics, uiState.trendBars) }
            item("trend") { TrendCard(uiState.trendMode, onTrendModeChange, uiState.trendBars) }
            item("breakdown") {
                BreakdownCard(uiState, onBreakdownModeChange) { key ->
                    when (uiState.breakdownMode) {
                        BreakdownMode.AGENT -> onAgentFilterChange(key.takeUnless { it == uiState.agentFilter })
                        BreakdownMode.MODEL -> onModelFilterChange(key.takeUnless { it == uiState.modelFilter })
                        BreakdownMode.PROVIDER -> onProviderFilterChange(key.takeUnless { it == uiState.providerFilter })
                    }
                }
            }
            item("limits") { LimitsCard(uiState.budgetStatus) { showLimits = true } }
            item("activity-title") { SectionTitle("Activity") }
            stickyHeader("activity-head") {
                Row(Modifier.fillMaxWidth().padding(top = 12.dp)
                    .clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .background(MaterialTheme.colorScheme.surfaceContainer).height(36.dp).padding(horizontal = 14.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    val style = MaterialTheme.typography.labelMedium.copy(fontSize = PaType.labelSmall.fontSize, fontWeight = FontWeight.SemiBold)
                    val color = MaterialTheme.colorScheme.onSurfaceVariant
                    Text("Time", Modifier.width(52.dp), style = style, color = color)
                    Text("Agent · model", Modifier.weight(1f), style = style, color = color)
                    Text("Tokens · cost", Modifier.width(92.dp), style = style, color = color, textAlign = TextAlign.End)
                }
            }
            if (uiState.activityRows.isEmpty()) item("empty-activity") {
                Text("No turns in this period.", Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainerLow).padding(16.dp),
                    style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            items(uiState.activityRows, key = { "turn:${it.turnId}" }) { row -> ActivityRowItem(row) { onRunDetailClick(row) } }
            item("load-more") {
                Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(bottomStart = 20.dp, bottomEnd = 20.dp))
                    .background(MaterialTheme.colorScheme.surfaceContainerLow)
                    .then(if (uiState.isLoadingMore || uiState.activityHasMore) Modifier.padding(12.dp) else Modifier.height(4.dp)),
                    contentAlignment = Alignment.Center) {
                    if (uiState.isLoadingMore) CircularProgressIndicator(Modifier.size(24.dp))
                    else if (uiState.activityHasMore) FilledTonalButton(onClick = onLoadMore) { Text("Load more") }
                }
            }
            item("help") {
                Text((if (estimated) "~ Some counts are estimated because the provider did not report usage. " else "") +
                    "Free models cost $0; token counts still apply to per-turn budgets.",
                    Modifier.padding(top = 12.dp, start = 4.dp, end = 4.dp),
                    style = MaterialTheme.typography.bodySmall.copy(fontSize = PaType.labelSmall.fontSize, lineHeight = 16.sp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        if (supportingPane && uiState.showRunDetail) uiState.runDetail?.let { detail ->
            VerticalDivider()
            Box(Modifier.weight(1f).fillMaxHeight()) {
                RunDetailSheetContent(detail, onDismissRunDetail) {
                    onDismissRunDetail(); onOpenChat(detail.agentId, detail.sessionId)
                }
            }
        }
        }
    }
    if (uiState.showFilterSheet) ModalBottomSheet(onDismissRequest = onToggleFilterSheet) {
        val choices = when (filterKind) {
            "Agent" -> uiState.agentOptions
            "Model" -> uiState.modelOptions.associateWith { it }
            else -> uiState.providerOptions.associateWith(::providerName)
        }
        val selected = when (filterKind) { "Agent" -> uiState.agentFilter; "Model" -> uiState.modelFilter; else -> uiState.providerFilter }
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp)) {
            SheetTitle("Filter by ${filterKind.lowercase()}")
            Column(Modifier.padding(top = 8.dp).clip(RoundedCornerShape(20.dp)), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                (mapOf<String?, String>(null to "All") + choices).forEach { (id, name) ->
                    Row(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainerLow).clickable {
                        when (filterKind) { "Agent" -> onAgentFilterChange(id); "Model" -> onModelFilterChange(id); else -> onProviderFilterChange(id) }
                        onToggleFilterSheet()
                    }.heightIn(min = 56.dp).padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        RadioButton(selected = selected == id, onClick = null)
                        Text(name, Modifier.padding(start = 16.dp), style = MaterialTheme.typography.bodyLarge)
                    }
                }
            }
        }
    }
    if (showLimits) ModalBottomSheet(onDismissRequest = { showLimits = false }) {
        LimitsEditor(uiState, onBudgetChange, onAgentFilterChange) { showLimits = false }
    }
    if (uiState.showRunDetail && !supportingPane) ModalBottomSheet(onDismissRequest = onDismissRunDetail) {
        uiState.runDetail?.let { detail -> RunDetailSheetContent(detail, onDismissRunDetail) {
            onDismissRunDetail(); onOpenChat(detail.agentId, detail.sessionId)
        } }
    }
}

private val CardShape = RoundedCornerShape(20.dp)

/** Prototype `U_PROV` display names; unknown providers keep their id, title-cased. */
internal fun providerName(id: String): String = when (id.lowercase()) {
    "kilo" -> "Kilo"
    "opencode" -> "OpenCode"
    "gemini" -> "Gemini"
    "openrouter" -> "OpenRouter"
    "openai" -> "OpenAI"
    "anthropic" -> "Anthropic"
    else -> id.replaceFirstChar { it.titlecase() }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, Modifier.padding(start = 4.dp, end = 4.dp, top = 20.dp),
        style = MaterialTheme.typography.titleSmall.copy(fontSize = PaType.bodyMedium.fontSize, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold),
        color = MaterialTheme.colorScheme.primary)
}

@Composable
private fun SheetTitle(text: String) {
    Text(text, Modifier.padding(horizontal = 4.dp, vertical = 4.dp),
        style = MaterialTheme.typography.headlineSmall.copy(fontSize = PaType.titleLarge.fontSize, lineHeight = 28.sp, fontWeight = FontWeight.SemiBold))
}

/** `.chip.drop`: 32dp, 8dp radius, outline when off, secondary container + check when on. */
@Composable
private fun DropChip(label: String, on: Boolean, leading: Int? = null, dropdown: Boolean = true, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val content = if (on) scheme.onSecondaryContainer else scheme.onSurfaceVariant
    Row(Modifier.heightIn(min = 48.dp).semantics { selected = on }, verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.height(32.dp).clip(RoundedCornerShape(8.dp))
            .then(if (on) Modifier.background(scheme.secondaryContainer) else Modifier.border(1.dp, scheme.outlineVariant, RoundedCornerShape(8.dp)))
            .clickable(onClick = onClick)
            .padding(start = if (on || leading != null) 10.dp else 16.dp, end = if (dropdown) 10.dp else 16.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val lead = leading ?: if (on) R.drawable.ms_check else null
            lead?.let { Icon(painterResource(it), null, Modifier.size(PaIconSize.Inline), tint = content) }
            Text(label, style = MaterialTheme.typography.labelLarge.copy(fontSize = PaType.bodyMedium.fontSize, fontWeight = FontWeight.Medium),
                color = content, maxLines = 1)
            if (dropdown) Icon(painterResource(R.drawable.ms_arrow_drop_down), null, Modifier.size(PaIconSize.Inline), tint = content)
        }
    }
}

@Composable
private fun DashboardCard(title: String, actions: (@Composable () -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().padding(top = 12.dp).clip(CardShape)
        .background(MaterialTheme.colorScheme.surfaceContainerLow).padding(16.dp)) {
        val configuration = LocalConfiguration.current
        val titleStyle = MaterialTheme.typography.titleMedium.copy(fontSize = PaType.bodyLarge.fontSize, lineHeight = 24.sp, fontWeight = FontWeight.SemiBold)
        if (actions != null && configuration.fontScale > 1.3f) {
            Text(title, style = titleStyle)
            Box(Modifier.padding(top = 8.dp)) { actions() }
        } else {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(title, Modifier.weight(1f), style = titleStyle)
                actions?.invoke()
            }
        }
        content()
    }
}

private val KpiValueStyle = TextStyle(fontFamily = RobotoFlexFamily, fontWeight = FontWeight.Bold, fontSize = PaType.headlineMedium.fontSize, lineHeight = 32.sp)

@Composable
fun KpiGrid(metrics: List<KpiMetric>, bars: List<TrendBar> = emptyList()) {
    // Prototype `sparkOf`: sparklines follow the Trend buckets, not the daily summary series.
    fun normalized(values: List<Double>): List<Float> {
        val max = values.maxOrNull()?.takeIf { it > 0 } ?: 1.0
        return values.map { (it / max).toFloat() }
    }
    val sparks = mapOf(
        "TOKENS" to normalized(bars.map { (it.inValue + it.outValue).toDouble() }),
        "COST" to normalized(bars.map { it.costUsd }),
    )
    Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        metrics.chunked(if (LocalConfiguration.current.fontScale > 1.3f) 1 else 2).forEach { chunk ->
            Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                chunk.forEach { metric ->
                    Column(Modifier.weight(1f).fillMaxHeight().clip(CardShape)
                        .background(MaterialTheme.colorScheme.surfaceContainerLow)
                        .padding(horizontal = 14.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        val secondary = MaterialTheme.colorScheme.onSurfaceVariant
                        Text(metric.label.uppercase(), style = MaterialTheme.typography.labelSmall.copy(fontSize = PaType.labelSmall.fontSize,
                            lineHeight = 16.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.24.sp), color = secondary)
                        val tilde = metric.value.startsWith("~")
                        Text(buildAnnotatedString {
                            if (tilde) withStyle(SpanStyle(color = secondary, fontWeight = FontWeight.Medium)) { append("~") }
                            append(metric.value.removePrefix("~"))
                        }, Modifier.semantics { if (tilde) contentDescription = "${metric.value.removePrefix("~")}, includes estimated counts" },
                            style = KpiValueStyle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(metric.subtitle, style = MaterialTheme.typography.bodySmall.copy(fontSize = PaType.labelSmall.fontSize, lineHeight = 16.sp),
                            color = secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Spacer(Modifier.weight(1f))
                        Row(Modifier.fillMaxWidth().padding(top = 4.dp), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween) {
                            Delta(metric.delta)
                            when {
                                metric.trailing != null -> Text(metric.trailing, style = MaterialTheme.typography.bodySmall.copy(fontSize = PaType.labelSmall.fontSize),
                                    color = secondary, maxLines = 1)
                                (sparks[metric.label]?.size ?: 0) > 1 ->
                                    Sparkline(sparks.getValue(metric.label), MaterialTheme.colorScheme.primary, Modifier.width(64.dp).height(20.dp))
                            }
                        }
                    }
                }
            }
        }
    }
}

/** `uDelta`: New / flat 0% / trending up (primary) / trending down (tertiary). */
@Composable
private fun Delta(delta: String) {
    val pct = delta.removeSuffix("%").toIntOrNull()
    val scheme = MaterialTheme.colorScheme
    val (icon, color, text) = when {
        pct == null -> Triple(null, scheme.onSurfaceVariant, "New")
        kotlin.math.abs(pct) < 2 -> Triple(R.drawable.ms_trending_flat, scheme.onSurfaceVariant, "0%")
        pct > 0 -> Triple(R.drawable.ms_trending_up, scheme.primary, "${pct}%")
        else -> Triple(R.drawable.ms_trending_down, scheme.tertiary, "${-pct}%")
    }
    Row(Modifier.semantics(mergeDescendants = true) {
        contentDescription = when { pct == null -> "New"; kotlin.math.abs(pct) < 2 -> "No change"; pct > 0 -> "Up $text"; else -> "Down $text" }
    }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        icon?.let { Icon(painterResource(it), null, Modifier.size(PaIconSize.Meta), tint = color) }
        Text(text, style = MaterialTheme.typography.labelSmall.copy(fontSize = PaType.labelSmall.fontSize, fontWeight = FontWeight.SemiBold), color = color)
    }
}

@Composable
fun Sparkline(data: List<Float>, color: Color, modifier: Modifier = Modifier) {
    Canvas(modifier) {
        val path = Path()
        val inset = 2.dp.toPx()
        data.forEachIndexed { i, v ->
            val x = i * size.width / (data.size - 1).coerceAtLeast(1)
            val y = size.height - inset - v.coerceIn(0f, 1f) * (size.height - 2 * inset)
            if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        drawPath(path, color, style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
    }
}

@Composable
private fun ModeButtons(labels: List<String>, selected: Int, onSelect: (Int) -> Unit) {
    val options = labels.mapIndexed { index, label -> PaButtonGroupOption(index.toString(), label) }
    val rows = if (LocalConfiguration.current.fontScale > 1.3f && options.size > 2) options.chunked(2) else listOf(options)
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        rows.forEach { row ->
            PaButtonGroup(options = row, selectedId = selected.toString(), onSelect = { onSelect(it.toInt()) })
        }
    }
}

@Composable
fun TrendCard(mode: TrendMode, onModeChange: (TrendMode) -> Unit, bars: List<TrendBar>) {
    var selectedIndex by remember(bars) { mutableStateOf<Int?>(null) }
    val cost = mode == TrendMode.COST
    fun total(b: TrendBar): Double = if (cost) b.costUsd else (b.inValue + b.outValue).toDouble()
    val maximum = bars.maxOfOrNull(::total)?.coerceAtLeast(1e-9) ?: 1e-9
    val scheme = MaterialTheme.colorScheme
    DashboardCard("Trend", actions = {
        Box(Modifier.width(172.dp)) {
            ModeButtons(TrendMode.entries.map { it.label }, mode.ordinal) { onModeChange(TrendMode.entries[it]) }
        }
    }) {
        if (bars.isEmpty()) {
            Text("No usage in this period.", Modifier.padding(top = 12.dp), style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant)
            return@DashboardCard
        }
        Row(Modifier.fillMaxWidth().padding(top = 16.dp).height(120.dp).semantics { contentDescription = "Usage per period" },
            horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.Bottom) {
            bars.forEachIndexed { i, bar ->
                val tot = total(bar)
                val isSel = selectedIndex == i
                val inFrac = if (cost) tot / maximum else bar.inValue / maximum
                val outFrac = if (cost) 0.0 else bar.outValue / maximum
                val alpha = if (isSel) 1f else 0.85f
                val inColor = scheme.primary.copy(alpha = alpha)
                val outColor = scheme.tertiaryContainer.copy(alpha = alpha)
                Box(Modifier.weight(1f).fillMaxHeight()
                    .then(if (isSel) Modifier.border(2.dp, scheme.primary, RoundedCornerShape(6.dp)).padding(4.dp) else Modifier)
                    .clip(RoundedCornerShape(6.dp))
                    .semantics { contentDescription = "${bar.bucket}: ${if (cost) UsageFormat.currency(tot) else UsageFormat.tokenCount(tot.toLong()) + " tokens"}"; selected = isSel }
                    .clickable { selectedIndex = if (isSel) null else i }) {
                    Canvas(Modifier.fillMaxSize()) {
                        val h = size.height
                        val inH = (maxOf(inFrac, if (tot > 0) 0.02 else 0.0).toFloat().coerceIn(0f, 1f)) * h
                        val outH = outFrac.toFloat().coerceIn(0f, 1f) * h
                        val r = CornerRadius(4.dp.toPx())
                        val topH = inH + outH
                        if (topH <= 0f) return@Canvas
                        // Rounded top on whichever segment is uppermost, square everywhere else.
                        val top = Path().apply { addRoundRect(RoundRect(Rect(0f, h - topH, size.width, h), r, r, CornerRadius.Zero, CornerRadius.Zero)) }
                        drawPath(top, if (outH > 0f) outColor else inColor)
                        if (outH > 0f && inH > 0f) drawRect(inColor, Offset(0f, h - inH), Size(size.width, inH))
                    }
                }
            }
        }
        Row(Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            bars.forEach { Text(it.bucket, Modifier.weight(1f), style = MaterialTheme.typography.labelSmall.copy(fontSize = PaType.labelSmall.fontSize),
                color = scheme.onSurfaceVariant, textAlign = TextAlign.Center, maxLines = 1) }
        }
        if (!cost) Row(Modifier.padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            listOf("Input" to scheme.primary, "Output" to scheme.tertiaryContainer).forEach { (label, color) ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(Modifier.size(10.dp).background(color, RoundedCornerShape(3.dp)))
                    Text(label, style = MaterialTheme.typography.bodySmall.copy(fontSize = PaType.labelSmall.fontSize), color = scheme.onSurfaceVariant)
                }
            }
        }
        val sel = selectedIndex?.let { bars.getOrNull(it) }
        val peak = bars.maxByOrNull(::total) ?: bars.first()
        Text(buildAnnotatedString {
            if (sel != null) {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(sel.bucket) }
                append(" · ${UsageFormat.tokenCount(sel.inValue.toLong())} in · ${UsageFormat.tokenCount(sel.outValue.toLong())} out · ${UsageFormat.currency(sel.costUsd)}")
            } else {
                append("Peak: ")
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(peak.bucket) }
                append(", " + if (cost) UsageFormat.currency(peak.costUsd) else UsageFormat.tokenCount(total(peak).toLong()) + " tokens")
            }
        }, Modifier.fillMaxWidth().padding(top = 10.dp).background(scheme.surfaceContainerHigh, RoundedCornerShape(8.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.bodyMedium.copy(fontSize = PaType.bodySmall.fontSize, lineHeight = 18.sp))
    }
}

@Composable
private fun BreakdownCard(uiState: UsageUiState, onModeChange: (BreakdownMode) -> Unit, onPick: (String) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    DashboardCard("Breakdown") {
        Box(Modifier.padding(top = 12.dp)) {
            ModeButtons(BreakdownMode.entries.map { it.label }, uiState.breakdownMode.ordinal) { onModeChange(BreakdownMode.entries[it]) }
        }
        Column(Modifier.padding(top = 8.dp)) {
            if (uiState.breakdownRows.isEmpty()) Text("No usage in this period.", style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant)
            uiState.breakdownRows.sortedByDescending { it.value }.forEachIndexed { index, row ->
                if (index > 0) HorizontalDivider(color = scheme.surfaceContainerHighest)
                val name = when (uiState.breakdownMode) {
                    BreakdownMode.AGENT -> uiState.agentOptions[row.key] ?: row.key
                    BreakdownMode.MODEL -> row.key
                    BreakdownMode.PROVIDER -> providerName(row.key)
                }
                Row(Modifier.fillMaxWidth().clickable { onPick(row.key) }.padding(vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (uiState.breakdownMode == BreakdownMode.AGENT) AgentAvatarBadge(avatarFor(row.key), 32.dp)
                    else Box(Modifier.size(32.dp).background(scheme.secondaryContainer, RoundedCornerShape(10.dp)), contentAlignment = Alignment.Center) {
                        Icon(painterResource(if (uiState.breakdownMode == BreakdownMode.MODEL) R.drawable.ms_neurology else R.drawable.ms_cloud),
                            null, Modifier.size(PaIconSize.Button), tint = scheme.onSecondaryContainer)
                    }
                    Column(Modifier.weight(1f)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(name, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium.copy(fontSize = PaType.bodyMedium.fontSize, lineHeight = 20.sp,
                                fontWeight = FontWeight.Medium), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(UsageFormat.tokenCount(row.value.toLong()), style = TextStyle(fontFamily = JetBrainsMonoFamily, fontSize = PaType.bodySmall.fontSize, lineHeight = 20.sp))
                        }
                        Box(Modifier.padding(top = 6.dp).fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)).background(scheme.surfaceContainerHighest)) {
                            Box(Modifier.fillMaxHeight().fillMaxWidth(row.share.coerceIn(0f, 1f)).clip(RoundedCornerShape(3.dp)).background(scheme.primary))
                        }
                        Text("${Math.round(row.share * 100)}% · ${row.label}", Modifier.padding(top = 4.dp),
                            style = MaterialTheme.typography.bodySmall.copy(fontSize = PaType.labelSmall.fontSize), color = scheme.onSurfaceVariant)
                    }
                }
            }
        }
    }
}

@Composable
fun LimitsCard(budget: BudgetStatus, onEdit: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val sub = MaterialTheme.typography.bodyMedium.copy(fontSize = PaType.bodyMedium.fontSize, lineHeight = 20.sp)
    DashboardCard("Limits", actions = { TextButton(onClick = onEdit) { Text("Edit") } }) {
        val limit = budget.dailyLimitUsd?.takeIf { it > 0 }
        Text("Daily paid spend ${UsageFormat.currency(budget.spendTodayUsd)}" + (limit?.let { " of ${UsageFormat.currency(it)}" } ?: " · no limit set"),
            Modifier.padding(top = 4.dp), style = sub, color = scheme.onSurfaceVariant)
        limit?.let {
            val ratio = (budget.spendTodayUsd / it).toFloat()
            Box(Modifier.padding(top = 10.dp).fillMaxWidth().height(8.dp).clip(RoundedCornerShape(4.dp)).background(scheme.surfaceContainerHighest)) {
                Box(Modifier.fillMaxHeight().fillMaxWidth(ratio.coerceIn(0f, 1f))
                    .background(if (ratio > 0.8f) LocalPaColors.current.ask else scheme.primary))
            }
        }
        if (budget.isHardCapExceeded) Text("Daily limit reached. Paid models are paused until tomorrow.",
            Modifier.padding(top = 8.dp), style = sub, color = scheme.error)
        Text("Per-turn token budget: ${if (budget.perTurnTokenBudget > 0) UsageFormat.tokenCount(budget.perTurnTokenBudget) else "default"}. A turn that reaches it pauses with a summary.",
            Modifier.padding(top = 12.dp), style = sub, color = scheme.onSurfaceVariant)
    }
}

@Composable
private fun LimitsEditor(state: UsageUiState, onSave: (String, Long) -> Unit, onAgentSelect: (String?) -> Unit, onClose: () -> Unit) {
    var kind by rememberSaveable { mutableStateOf("cost_day") }
    var value by rememberSaveable(kind, state.agentFilter) { mutableStateOf(
        if (kind == "cost_day") state.budgetStatus.dailyLimitUsd?.toString() ?: ""
        else state.budgetStatus.perTurnTokenBudget.takeIf { it > 0 }?.toString() ?: ""
    ) }
    val parsed = value.toDoubleOrNull()?.takeIf { it.isFinite() && it > 0 }
    val units = parsed?.let { if (kind == "cost_day") it * 1_000_000 else it }
    val valid = units != null && units >= 1 && units < Long.MAX_VALUE.toDouble() && (kind != "tokens_turn" || state.agentFilter != null)
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        SheetTitle("Limits")
        ModeButtons(listOf("Daily cost", "Per-turn tokens"), if (kind == "cost_day") 0 else 1) { kind = if (it == 0) "cost_day" else "tokens_turn" }
        if (kind == "tokens_turn") {
            Text("Agent", style = MaterialTheme.typography.titleSmall)
            state.agentOptions.forEach { (id, name) ->
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable { onAgentSelect(id) }, verticalAlignment = Alignment.CenterVertically) {
                    RadioButton(selected = state.agentFilter == id, onClick = null)
                    Text(name, Modifier.padding(start = 12.dp))
                }
            }
        }
        OutlinedTextField(value, { value = it }, label = { Text(if (kind == "cost_day") "Daily budget (USD)" else "Token budget") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.fillMaxWidth(), singleLine = true,
            isError = value.isNotEmpty() && parsed == null,
            supportingText = { Text(if (kind == "tokens_turn" && state.agentFilter == null) "Pick an agent first." else "Enter a positive limit.") })
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
            if ((kind == "cost_day" && state.budgetStatus.dailyLimitUsd != null) || (kind == "tokens_turn" && state.budgetStatus.perTurnTokenBudget > 0)) {
                TextButton(onClick = { onSave(kind, 0); onClose() }) { Text("Remove limit") }
            }
            TextButton(onClick = onClose) { Text("Cancel") }
            Button(onClick = { onSave(kind, units!!.toLong()); onClose() }, enabled = valid) { Text("Save") }
        }
    }
}

private val PausedStops = listOf("paused", "stuck", "failing", "budget", "ceiling")

@Composable
fun ActivityRowItem(row: ActivityRow, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val mono12 = TextStyle(fontFamily = JetBrainsMonoFamily, fontSize = PaType.labelSmall.fontSize, lineHeight = 16.sp)
    val paused = row.ok && row.stopReason in PausedStops
    val status = if (!row.ok) "Failed" else if (paused) "Paused" else "Completed"
    Column(Modifier.fillMaxWidth().background(scheme.surfaceContainerLow)) {
        HorizontalDivider(color = scheme.surfaceContainerHighest)
        Row(Modifier.fillMaxWidth().clickable(onClick = onClick).heightIn(min = 56.dp).padding(horizontal = 14.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(row.timeAgo, Modifier.width(52.dp), style = mono12, color = scheme.onSurfaceVariant)
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(Modifier.size(8.dp).background(when { !row.ok -> scheme.error; paused -> LocalPaColors.current.ask; else -> scheme.primary }, CircleShape)
                        .semantics { contentDescription = status })
                    Text(row.agentName, style = MaterialTheme.typography.bodyMedium.copy(fontSize = PaType.bodyMedium.fontSize, lineHeight = 20.sp, fontWeight = FontWeight.Medium),
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Text(row.goal ?: row.model, style = MaterialTheme.typography.bodySmall.copy(fontSize = PaType.labelSmall.fontSize, lineHeight = 16.sp),
                    color = scheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Column(Modifier.width(92.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text("${UsageFormat.tokenCount(row.tokensIn)}→${UsageFormat.tokenCount(row.tokensOut)}", style = mono12, maxLines = 1)
                if (row.isFree) FreeBadge() else Text(UsageFormat.currency(row.costUsd), style = mono12)
            }
        }
    }
}

@Composable
private fun FreeBadge() {
    Text("FREE", Modifier.background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(6.dp)).padding(horizontal = 6.dp),
        style = MaterialTheme.typography.labelSmall.copy(fontSize = PaType.labelSmall.fontSize, lineHeight = 16.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.44.sp),
        color = MaterialTheme.colorScheme.onPrimaryContainer)
}

@Composable
fun RunDetailSheetContent(detail: RunDetail, onDismiss: () -> Unit, onOpenChat: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val last = detail.rounds.lastOrNull()
    val status = when {
        detail.rounds.any { !it.ok } -> "Failed, provider error after fallback"
        last?.stopReason in PausedStops -> "Paused, ${pauseReason(last?.stopReason)}"
        else -> "Completed"
    }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp)) {
        SheetTitle(detail.goal ?: "Run detail")
        Text(listOf(detail.agentName, detail.model, detail.whenLabel, status).filter { it.isNotBlank() }.joinToString(" · "),
            Modifier.padding(start = 4.dp, end = 4.dp, top = 4.dp),
            style = MaterialTheme.typography.bodyMedium.copy(fontSize = PaType.bodyMedium.fontSize, lineHeight = 20.sp), color = scheme.onSurfaceVariant)
        val stats = listOf("Input" to UsageFormat.tokenCount(detail.inputTokens), "Output" to UsageFormat.tokenCount(detail.outputTokens),
            "Cached" to UsageFormat.tokenCount(detail.cachedTokens),
            "Cost" to if (detail.isFree) "Free" else UsageFormat.currency(detail.costUsd),
            "Requests" to detail.requestCount.toString(), "Avg latency" to UsageFormat.seconds(detail.avgLatencyMs))
        Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            stats.chunked(3).forEach { chunk -> Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                chunk.forEach { (label, value) ->
                    Column(Modifier.weight(1f).background(scheme.surfaceContainer, RoundedCornerShape(8.dp)).padding(horizontal = 10.dp, vertical = 8.dp)
                        .semantics(mergeDescendants = true) {}) {
                        Text(label, style = MaterialTheme.typography.labelSmall.copy(fontSize = PaType.labelSmall.fontSize, fontWeight = FontWeight.SemiBold), color = scheme.onSurfaceVariant)
                        Text(value, style = TextStyle(fontFamily = JetBrainsMonoFamily, fontSize = PaType.bodyLarge.fontSize, lineHeight = 22.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            } }
        }
        SectionTitle("Timeline")
        Column(Modifier.padding(top = 8.dp)) {
            detail.rounds.forEachIndexed { i, round ->
                if (i > 0) HorizontalDivider(color = scheme.surfaceContainerHighest)
                Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Icon(painterResource(when (round.purpose) {
                        "chat" -> R.drawable.ms_chat
                        "summary" -> R.drawable.ms_summarize
                        "compaction" -> R.drawable.ms_compress
                        else -> R.drawable.ms_build
                    }), null, Modifier.size(PaIconSize.Standard).padding(2.dp), tint = scheme.primary)
                    Column(Modifier.weight(1f)) {
                        Text(when (round.purpose) {
                            "tool_round" -> "Round ${i + 1}"
                            "summary" -> "Pause summary"
                            "compaction" -> "Compaction"
                            "chat" -> if (i == detail.rounds.lastIndex) "Final answer" else "Round ${i + 1}"
                            else -> round.purpose.replaceFirstChar { it.titlecase() }
                        }, style = MaterialTheme.typography.bodyMedium.copy(fontSize = PaType.bodyMedium.fontSize, lineHeight = 20.sp, fontWeight = FontWeight.Medium))
                        Text(UsageFormat.seconds(round.latencyMs) + (if (round.estimated) " · estimated" else "") + (if (!round.ok) " · failed" else ""),
                            style = MaterialTheme.typography.bodySmall.copy(fontSize = PaType.labelSmall.fontSize), color = if (round.ok) scheme.onSurfaceVariant else scheme.error)
                    }
                    Text("${UsageFormat.tokenCount(round.tokensIn)}→${UsageFormat.tokenCount(round.tokensOut)}",
                        style = TextStyle(fontFamily = JetBrainsMonoFamily, fontSize = PaType.labelSmall.fontSize, lineHeight = 20.sp), color = scheme.onSurfaceVariant)
                }
            }
        }
        Row(Modifier.fillMaxWidth().padding(top = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
            TextButton(onClick = onDismiss) { Text("Close") }
            Button(onClick = onOpenChat, enabled = detail.agentId.isNotBlank()) { Text("Open chat") }
        }
    }
}

private fun pauseReason(stop: String?): String = when (stop) {
    "stuck" -> "it was repeating the same step"
    "failing" -> "tools kept failing"
    "budget" -> "it reached the per-turn token budget"
    "ceiling" -> "it reached the step limit"
    else -> "waiting for you"
}
