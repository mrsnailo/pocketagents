package com.pocketagents.ui.usage

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.bridge.BridgeTransport
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

private const val TAG = "UsageViewModel"

class UsageViewModel private constructor(
    private var bridgeClient: BridgeTransport?,
    private val context: Context?,
    private val initialSegment: UsageSegment = UsageSegment.WEEK,
    private val initialAgentFilter: String? = null,
    private val projectId: String = "default",
) {
    private var _uiState = UsageUiState(segment = initialSegment, agentFilter = initialAgentFilter)
    val uiState: UsageUiState
        get() = _uiState

    private val observers = mutableListOf<(UsageUiState) -> Unit>()
    private val configIoExecutor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private var reconnecting = false
    private var disposed = false
    private val requests = mutableMapOf<String, Boolean>()

    private fun runOnMain(block: () -> Unit) {
        val dispatch = try { Looper.myLooper() != Looper.getMainLooper() } catch (_: Exception) { false }
        if (dispatch) Handler(Looper.getMainLooper()).post(block) else block()
    }

    private fun updateSync(fn: (UsageUiState) -> UsageUiState) {
        _uiState = fn(_uiState)
        val snapshot = _uiState
        observers.forEach { it(snapshot) }
    }

    private fun updateOnMain(fn: (UsageUiState) -> UsageUiState) {
        runOnMain { updateSync(fn) }
    }

    fun observeState(listener: (UsageUiState) -> Unit) {
        runOnMain {
            observers.add(listener)
            listener(_uiState)
        }
    }

    fun connect(lifecycleOwner: androidx.lifecycle.LifecycleOwner? = null) {
        lifecycleOwner?.lifecycle?.addObserver(object : androidx.lifecycle.DefaultLifecycleObserver {
            override fun onDestroy(owner: androidx.lifecycle.LifecycleOwner) = disconnect()
        })
        val existing = bridgeClient
        if (existing != null) {
            runOnMain {
                wireBridgeClient(existing)
                existing.connect()
            }
            return
        }
        configIoExecutor.execute {
            val (port, token) = readBridgeConfig(context)
            runOnMain {
                val client = BridgeClient("ws://$BRIDGE_HOST:$port", token)
                bridgeClient = client
                wireBridgeClient(client)
                client.connect()
            }
        }
    }

    private fun wireBridgeClient(client: BridgeTransport) {
        client.onReady = { runOnMain { onBridgeReady() } }
        client.onMessage = { type, payload, _ -> runOnMain { handleIncomingFrame(type, payload) } }
        client.onError = { _, message, _ -> updateOnMain { it.copy(error = message, isLoading = false, isLoadingMore = false) } }
        client.onDisconnected = { runOnMain { onDisconnected() } }
    }

    private fun onBridgeReady() {
        updateOnMain { it.copy(connected = true, isLoading = false) }
        send("usage.filters", JSONObject())
        queryAll()
    }

    private fun onDisconnected() {
        if (disposed) return
        updateOnMain { it.copy(connected = false, isLoading = false, isLoadingMore = false) }
        if (!reconnecting) {
            reconnecting = true
            configIoExecutor.schedule({
                runOnMain { reconnecting = false; if (!disposed) connect() }
            }, 2, TimeUnit.SECONDS)
        }
    }

    fun disconnect() {
        if (disposed) return
        disposed = true
        bridgeClient?.disconnect()
        bridgeClient = null
        configIoExecutor.shutdown()
    }

    private fun queryAll() {
        requests.clear()
        activityRange = null
        updateOnMain { it.copy(isLoading = true, isLoadingMore = false, error = null,
            activityRows = emptyList(), activityCursor = null, activityHasMore = false) }
        querySummary()
        queryTrend()
        queryBreakdown()
        queryBudget()
        queryActivity()
    }

    private fun send(type: String, payload: JSONObject) {
        if (type in listOf("usage.query", "usage.turns", "usage.turn")) {
            val queryId = UUID.randomUUID().toString()
            requests[queryId] = payload.has("cursor")
            payload.put("queryId", queryId)
        }
        bridgeClient?.send(type, payload)
    }

    private fun querySummary() {
        val range = when (_uiState.segment) {
            UsageSegment.TODAY -> "today"
            else -> "${_uiState.segment.days}d"
        }
        val filter = buildFilter()
        val payload = JSONObject()
            .put("range", range)
            .put("groupBy", "day")
        filter?.let { payload.put("filter", it.toJson() as Any) }
        send("usage.query", payload)
    }

    private fun queryTrend() {
        val range = when (_uiState.segment) {
            UsageSegment.TODAY -> "today"
            else -> "${_uiState.segment.days}d"
        }
        val groupBy = when (_uiState.trendMode) {
            TrendMode.TOKENS -> "hour"
            TrendMode.COST -> "hour"
        }
        val filter = buildFilter()
        val payload = JSONObject()
            .put("range", range)
            .put("groupBy", groupBy)
        filter?.let { payload.put("filter", it.toJson() as Any) }
        send("usage.query", payload)
    }

    private fun queryBreakdown() {
        val range = when (_uiState.segment) {
            UsageSegment.TODAY -> "today"
            else -> "${_uiState.segment.days}d"
        }
        val groupBy = when (_uiState.breakdownMode) {
            BreakdownMode.AGENT -> "agent"
            BreakdownMode.MODEL -> "model"
            BreakdownMode.PROVIDER -> "provider"
        }
        val filter = buildFilter()
        val payload = JSONObject()
            .put("range", range)
            .put("groupBy", groupBy)
        filter?.let { payload.put("filter", it.toJson() as Any) }
        send("usage.query", payload)
    }

    private fun queryBudget() {
        send("budgets.list", JSONObject())
    }

    private var activityRequestPaginated = false
    private var activityRange: JSONObject? = null

    private fun queryActivity(cursor: String? = null) {
        activityRequestPaginated = cursor != null
        val now = System.currentTimeMillis()
        val rangeStart = when (_uiState.segment) {
            UsageSegment.TODAY -> {
                val cal = java.util.Calendar.getInstance()
                cal.set(java.util.Calendar.HOUR_OF_DAY, 0)
                cal.set(java.util.Calendar.MINUTE, 0)
                cal.set(java.util.Calendar.SECOND, 0)
                cal.set(java.util.Calendar.MILLISECOND, 0)
                cal.timeInMillis
            }
            else -> now - (_uiState.segment.days.toLong() * 86_400_000)
        }
        val filter = buildFilter()
        if (cursor == null) activityRange = JSONObject().put("from", rangeStart).put("to", now)
        val payload = JSONObject()
            .put("range", activityRange ?: return)
            .put("limit", 20)
        cursor?.let { payload.put("cursor", it) }
        filter?.let { payload.put("filter", it.toJson() as Any) }
        if (cursor != null) {
            updateOnMain { it.copy(isLoadingMore = true) }
        }
        send("usage.turns", payload)
    }

    private fun buildFilter(): UsageFrames.Filter? {
        val filter = UsageFrames.Filter(
            projectId = projectId,
            agentId = _uiState.agentFilter,
            model = _uiState.modelFilter,
            provider = _uiState.providerFilter,
        )
        return filter
    }

    internal fun handleIncomingFrame(type: String, payload: JSONObject) {
        if (type in listOf("usage.summary", "usage.turns", "usage.turn")) {
            val paginated = requests.remove(payload.optString("queryId")) ?: return
            if (type == "usage.turns") activityRequestPaginated = paginated
        }
        when (type) {
            "usage.filters" -> {
                val agents = payload.optJSONArray("agents") ?: JSONArray()
                fun strings(key: String): List<String> {
                    val a = payload.optJSONArray(key) ?: JSONArray()
                    return (0 until a.length()).map { a.getString(it) }
                }
                updateOnMain { it.copy(
                    agentOptions = (0 until agents.length()).associate { i -> agents.getJSONObject(i).let { it.getString("id") to it.getString("name") } },
                    modelOptions = strings("models"), providerOptions = strings("providers"),
                ) }
            }
            "usage.summary" -> handleSummary(payload)
            "usage.turns" -> handleTurns(payload)
            "usage.turn" -> handleTurnDetail(payload)
            "budgets.list" -> handleBudgets(payload)
            "budgets.set" -> if (payload.optBoolean("ok")) { queryBudget(); querySummary() }
                else updateOnMain { it.copy(error = payload.optString("reason", "Unable to save limit")) }
            else -> {}
        }
    }

    private fun handleSummary(payload: JSONObject) {
        val summary = payload.optJSONObject("summary") ?: JSONObject()
        val totals = summary.optJSONObject("totals") ?: JSONObject()
        val prev = summary.optJSONObject("previousTotals") ?: JSONObject()

        val groupBy = summary.optString("groupBy", "day")
        val breakdown = summary.optJSONArray("breakdown") ?: JSONArray()
        val series = summary.optJSONArray("series") ?: JSONArray()
        val budgetStatus = summary.optJSONObject("budgetStatus") ?: JSONObject()

        // KPI metrics from totals
        val totalCalls = totals.optInt("calls", 0)
        val totalInput = totals.optLong("inputTokens", 0)
        val totalOutput = totals.optLong("outputTokens", 0)
        val totalCost = totals.optDouble("costUsd", 0.0)
        val freeShare = totals.optDouble("freeShare", 0.0)
        val estimatedShare = totals.optDouble("estimatedShare", 0.0)

        val prevCalls = prev.optInt("calls", 0)
        val prevInput = prev.optLong("inputTokens", 0)
        val prevOutput = prev.optLong("outputTokens", 0)
        val prevCost = prev.optDouble("costUsd", 0.0)

        val kpis = buildKpis(
            totalCalls, totalInput, totalOutput, totalCost, freeShare, estimatedShare,
            prevCalls, prevInput, prevOutput, prevCost,
            series,
        )
        if (groupBy == "day") updateOnMain { it.copy(
            kpiMetrics = kpis.map { metric -> when (metric.label) {
                "TURNS" -> metric.copy(value = totals.optInt("turns").toString(), subtitle = if (totalCalls == 1) "1 model request" else "$totalCalls model requests", delta = UsageFormat.deltaString(totals.optDouble("turns"), prev.optDouble("turns")).first,
                    trailing = String.format(java.util.Locale.US, "%.1f / turn", if (totals.optInt("turns") > 0) totalCalls.toDouble() / totals.optInt("turns") else 0.0))
                "AVG LATENCY" -> metric.copy(value = String.format(java.util.Locale.US, "%.1fs", totals.optDouble("latencyMs") / 1000), subtitle = "per model request", delta = UsageFormat.deltaString(totals.optDouble("latencyMs"), prev.optDouble("latencyMs")).first)
                else -> metric
            } }, isLoading = false,
            budgetStatus = it.budgetStatus.copy(
                spendTodayUsd = budgetStatus.optDouble("spendTodayUsd"),
                dailyLimitUsd = if (budgetStatus.isNull("dailyLimitUsd")) null else budgetStatus.optDouble("dailyLimitUsd"),
                spendMonthUsd = budgetStatus.optDouble("spendMonthUsd"),
                isHardCapExceeded = budgetStatus.optBoolean("isHardCapExceeded"),
            )
        ) }

        // Trend bars
        if (groupBy == "hour") {
        if (_uiState.trendMode == TrendMode.TOKENS) {
            val bars = buildTrendBarsTokens(chartSeries(series))
            updateOnMain { it.copy(trendBars = bars) }
        } else {
            val bars = buildTrendBarsCost(chartSeries(series))
            updateOnMain { it.copy(trendBars = bars) }
        }

        }
        // Only categorical responses populate breakdown.
        if (groupBy == _uiState.breakdownMode.name.lowercase()) {
        val rows = buildBreakdownRows(breakdown)
        updateOnMain { it.copy(breakdownRows = rows) }
        }
    }

    private fun buildKpis(
        calls: Int, input: Long, output: Long, cost: Double, freeShare: Double, estimatedShare: Double,
        prevCalls: Int, prevInput: Long, prevOutput: Long, prevCost: Double,
        series: JSONArray,
    ): List<KpiMetric> {
        val tokensLabel = "TOKENS"
        val tokensValue = (if (estimatedShare > 0) "~" else "") + UsageFormat.tokenCount(input + output)
        val (tokensDelta, tokensPos) = UsageFormat.deltaString((input + output).toDouble(), (prevInput + prevOutput).toDouble())
        val tokensSpark = buildSparkline(jsonArrayToFloats(series) { (it.optLong("inputTokens", 0) + it.optLong("outputTokens", 0)).toFloat() })

        val costLabel = "COST"
        val costValue = UsageFormat.currency(cost)
        val (costDelta, costPos) = UsageFormat.deltaString(cost, prevCost)
        val costSpark = buildSparkline(jsonArrayToFloats(series) { it.optDouble("costUsd", 0.0).toFloat() })

        val turnsValue = calls.toString()
        val (turnsDelta, turnsPos) = UsageFormat.deltaString(calls.toDouble(), prevCalls.toDouble())
        val turnsSpark = buildSparkline(jsonArrayToFloats(series) { it.optInt("calls", 0).toFloat() })

        val avgLatencyValue = if (calls > 0) {
            val totalLatency = jsonArrayToDoubles(series) { it.optDouble("latencyMs", 0.0) }.sum()
            "${Math.round(totalLatency / calls * 1000)} ms"
        } else "—"
        val latencySpark = buildSparkline(jsonArrayToFloats(series) { it.optDouble("latencyMs", 0.0).toFloat() })

        return listOf(
            KpiMetric(tokensLabel, tokensValue, tokensDelta, tokensPos, tokensSpark, "in ${UsageFormat.tokenCount(input)} · out ${UsageFormat.tokenCount(output)}"),
            KpiMetric(costLabel, costValue, costDelta, costPos, costSpark, "${Math.round(freeShare * 100)}% on free models"),
            KpiMetric("TURNS", turnsValue, turnsDelta, turnsPos, turnsSpark),
            KpiMetric("AVG LATENCY", avgLatencyValue, "", false, latencySpark),
        )
    }

    private fun jsonArrayToFloats(array: JSONArray, mapper: (JSONObject) -> Float): List<Float> {
        val result = mutableListOf<Float>()
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            result.add(mapper(obj))
        }
        return result
    }

    private fun jsonArrayToDoubles(array: JSONArray, mapper: (JSONObject) -> Double): List<Double> {
        val result = mutableListOf<Double>()
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            result.add(mapper(obj))
        }
        return result
    }

    private fun buildSparkline(values: List<Float>): List<Float> {
        if (values.isEmpty()) return emptyList()
        val max = values.maxOrNull() ?: 1f
        return values.map { if (max > 0) it / max else 0f }
    }

    private fun chartSeries(series: JSONArray): JSONArray {
        val count = when (_uiState.segment) { UsageSegment.TODAY -> 6; UsageSegment.WEEK -> 7; UsageSegment.MONTH -> 10; UsageSegment.QUARTER -> 13 }
        val now = java.time.ZonedDateTime.now()
        val start = if (_uiState.segment == UsageSegment.TODAY) now.toLocalDate().atStartOfDay(now.zone)
            else now.minusDays(_uiState.segment.days.toLong())
        val span = if (_uiState.segment == UsageSegment.TODAY) 24.0 * 3600_000 else _uiState.segment.days * 86_400_000.0
        val bins = (0 until count).map { i ->
            val stamp = start.plusNanos((span / count * i * 1_000_000).toLong())
            val label = when (_uiState.segment) {
                UsageSegment.TODAY -> "%02d".format(i * 4)
                UsageSegment.WEEK -> stamp.format(java.time.format.DateTimeFormatter.ofPattern("EEE"))
                UsageSegment.MONTH -> "${((count - i) * _uiState.segment.days.toDouble() / count).toInt()}d"
                UsageSegment.QUARTER -> "W${i + 1}"
            }
            JSONObject().put("bucket", label).put("inputTokens", 0L).put("outputTokens", 0L).put("costUsd", 0.0)
        }
        for (i in 0 until series.length()) {
            val row = series.getJSONObject(i)
            val stamp = runCatching { java.time.LocalDateTime.parse(row.getString("bucket") + ":00:00").atZone(now.zone).toInstant().toEpochMilli() }.getOrNull() ?: continue
            val index = (((stamp - start.toInstant().toEpochMilli()) / span) * count).toInt().coerceIn(0, count - 1)
            val bin = bins[index]
            for (key in listOf("inputTokens", "outputTokens")) bin.put(key, bin.optLong(key) + row.optLong(key))
            bin.put("costUsd", bin.optDouble("costUsd", 0.0) + row.optDouble("costUsd", 0.0))
        }
        return JSONArray(bins)
    }

    private fun buildTrendBarsTokens(series: JSONArray): List<TrendBar> {
        val bars = mutableListOf<TrendBar>()
        for (i in 0 until series.length()) {
            val bucket = series.optJSONObject(i) ?: continue
            val label = bucket.optString("bucket", "")
            val input = bucket.optLong("inputTokens", 0)
            val output = bucket.optLong("outputTokens", 0)
            bars.add(TrendBar(label, input.toFloat(), output.toFloat(), UsageFormat.tokenCount(input + output), bucket.optDouble("costUsd", 0.0)))
        }
        return bars
    }

    private fun buildTrendBarsCost(series: JSONArray): List<TrendBar> {
        val bars = mutableListOf<TrendBar>()
        for (i in 0 until series.length()) {
            val bucket = series.optJSONObject(i) ?: continue
            val label = bucket.optString("bucket", "")
            val cost = bucket.optDouble("costUsd", 0.0)
            bars.add(TrendBar(label, bucket.optLong("inputTokens", 0).toFloat(), bucket.optLong("outputTokens", 0).toFloat(), UsageFormat.currency(cost), cost))
        }
        return bars
    }

    private fun buildBreakdownRows(breakdown: JSONArray): List<BreakdownRow> {
        val rows = mutableListOf<BreakdownRow>()
        var total: Float = 0f
        for (i in 0 until breakdown.length()) {
            val row = breakdown.optJSONObject(i) ?: continue
            val key = row.optString("key", "")
            val calls = row.optLong("inputTokens") + row.optLong("outputTokens")
            total += calls
        }
        for (i in 0 until breakdown.length()) {
            val row = breakdown.optJSONObject(i) ?: continue
            val key = row.optString("key", "")
            val calls = row.optInt("calls", 0)
            val input = row.optLong("inputTokens", 0)
            val output = row.optLong("outputTokens", 0)
            val cost = row.optDouble("costUsd", 0.0)
            val share = if (total > 0) (input + output) / total else 0f
            val label = when (_uiState.breakdownMode) {
                BreakdownMode.AGENT -> "$key · ${UsageFormat.tokenCount(input + output)}"
                BreakdownMode.MODEL -> "$key · ${UsageFormat.tokenCount(input + output)}"
                BreakdownMode.PROVIDER -> "$key · ${UsageFormat.currency(cost)}"
            }
            rows.add(BreakdownRow(key, (input + output).toFloat(), share, "${row.optInt("turns").let { if (it == 1) "1 turn" else "$it turns" }} · ${if (cost > 0) UsageFormat.currency(cost) else "Free"}"))
        }
        return rows
    }

    private fun handleTurns(payload: JSONObject) {
        val result = UsageFrames.UsageTurnsResult(
            rows = payload.optJSONArray("rows")?.let { array ->
                val list = mutableListOf<UsageFrames.UsageTurnSummaryRow>()
                for (i in 0 until array.length()) {
                    val row = array.optJSONObject(i) ?: continue
                    list.add(UsageFrames.UsageTurnSummaryRow(
                        turnId = row.optString("turnId", ""),
                        agentId = row.optString("agentId", ""),
                        agentName = row.optString("agentName", ""),
                        sessionId = row.optString("sessionId", ""),
                        provider = row.optString("provider", ""),
                        model = row.optString("model", ""),
                        requestCount = row.optInt("requestCount", 0),
                        tokensIn = row.optLong("tokensIn", 0),
                        tokensOut = row.optLong("tokensOut", 0),
                        tokensCached = row.optLong("tokensCached", 0),
                        costUsd = row.optDouble("costUsd", 0.0),
                        freeCount = row.optInt("freeCount", 0),
                        estimatedCount = row.optInt("estimatedCount", 0),
                        ok = row.optInt("ok", 1),
                        stopReason = row.opt("stopReason") as? String,
                        errorCode = row.opt("errorCode") as? String,
                        latencyMs = row.optLong("latencyMs", 0),
                        lastTs = row.optLong("lastTs", 0),
                    ))
                }
                list
            } ?: emptyList(),
            // Android optString coerces JSONObject.NULL to the literal "null".
            nextCursor = (payload.opt("nextCursor") as? String)?.takeIf { it.isNotBlank() && it != "null" },
            error = payload.opt("error") as? String,
        )

        if (result.error == "USAGE_CURSOR_INVALID" && activityRequestPaginated) {
            // A stale/older runtime cursor can be recovered once by reloading page one.
            updateOnMain { it.copy(activityCursor = null, activityHasMore = false, error = null) }
            queryActivity()
            return
        }
        if (result.error != null) {
            updateOnMain { it.copy(isLoadingMore = false, error = result.error) }
            return
        }

        val newRows = result.rows.map { row ->
            val isFree = row.requestCount > 0 && row.freeCount == row.requestCount && row.costUsd == 0.0
            val cost = if (isFree) 0.0 else row.costUsd
            ActivityRow(
                turnId = row.turnId,
                agentId = row.agentId,
                agentName = row.agentName,
                timeAgo = UsageFormat.timeAgo(row.lastTs),
                model = row.model,
                provider = row.provider,
                tokensIn = row.tokensIn,
                tokensOut = row.tokensOut,
                costUsd = cost,
                isFree = isFree,
                ok = row.ok == 1,
                stopReason = row.stopReason,
                goal = payload.optJSONArray("rows")?.optJSONObject(result.rows.indexOf(row))?.opt("goal") as? String,
                lastTs = row.lastTs,
            )
        }

        updateOnMain { current ->
            val combined = if (activityRequestPaginated) (current.activityRows + newRows).distinctBy { it.turnId } else newRows
            current.copy(
                activityRows = combined,
                activityHasMore = result.nextCursor != null,
                activityCursor = result.nextCursor,
                isLoadingMore = false,
            )
        }
    }

    private fun handleBudgets(payload: JSONObject) {
        val rows = payload.optJSONArray("rows")?.let { array ->
            val list = mutableListOf<UsageFrames.BudgetRow>()
            for (i in 0 until array.length()) {
                val row = array.optJSONObject(i) ?: continue
                list.add(UsageFrames.BudgetRow(
                    scope = row.optString("scope", ""),
                    scopeId = row.optString("scopeId", ""),
                    kind = row.optString("kind", ""),
                    limitValue = row.optLong("limitValue", 0),
                    updatedAt = row.optLong("updatedAt", 0),
                ))
            }
            list
        } ?: emptyList()

        val perTurnBudget = rows.firstOrNull { it.kind == "tokens_turn" && it.scope == "agent" && it.scopeId == _uiState.agentFilter }?.limitValue ?: 0L
        updateOnMain { it.copy(budgetStatus = it.budgetStatus.copy(perTurnTokenBudget = perTurnBudget)) }
    }

    private fun handleTurnDetail(payload: JSONObject) {
        val turnId = pendingRunDetailTurnId ?: return
        if (payload.optString("turnId") != turnId) return
        val rows = payload.optJSONArray("rows") ?: JSONArray()
        if (rows.length() == 0) {
            pendingRunDetailTurnId = null
            updateOnMain { it.copy(error = "No usage details for this run") }
            return
        }

        val rounds = mutableListOf<RunRound>()
        for (i in 0 until rows.length()) {
            val r = rows.optJSONObject(i) ?: continue
            rounds.add(RunRound(
                round = r.optInt("round", 0),
                purpose = r.optString("purpose", ""),
                tokensIn = r.optLong("tokens_in", 0),
                tokensOut = r.optLong("tokens_out", 0),
                costUsd = r.optDouble("cost_usd_micros", 0.0) / 1_000_000.0,
                latencyMs = r.optLong("latency_ms", 0),
                ok = r.optInt("ok", 1) == 1,
                stopReason = r.opt("stop_reason") as? String,
                estimated = r.optInt("estimated") == 1,
            ))
        }

        val inputTotal = rounds.sumOf { it.tokensIn }
        val outputTotal = rounds.sumOf { it.tokensOut }
        val costTotal = rounds.sumOf { it.costUsd }
        val avgLatency = if (rounds.isNotEmpty()) Math.round(rounds.map { it.latencyMs.toDouble() }.average()) else 0L

        val detail = RunDetail(
            turnId = turnId,
            goal = payload.opt("goal") as? String,
            agentName = _uiState.activityRows.firstOrNull { it.turnId == turnId }?.agentName ?: "Unknown",
            model = _uiState.activityRows.firstOrNull { it.turnId == turnId }?.model ?: "",
            provider = _uiState.activityRows.firstOrNull { it.turnId == turnId }?.provider ?: "",
            inputTokens = inputTotal,
            outputTokens = outputTotal,
            cachedTokens = (0 until rows.length()).sumOf { rows.getJSONObject(it).optLong("tokens_cached") },
            agentId = rows.getJSONObject(0).optString("agent_id"),
            sessionId = rows.getJSONObject(0).optString("session_id"),
            costUsd = costTotal,
            requestCount = rounds.size,
            avgLatencyMs = avgLatency,
            rounds = rounds,
            whenLabel = _uiState.activityRows.firstOrNull { it.turnId == turnId }?.lastTs?.let(UsageFormat::runWhen) ?: "",
            isFree = _uiState.activityRows.firstOrNull { it.turnId == turnId }?.isFree ?: false,
        )

        pendingRunDetailTurnId = null
        updateOnMain { it.copy(runDetail = detail, showRunDetail = true) }
    }

    /** Public API for UI actions */

    fun setSegment(segment: UsageSegment) {
        if (segment == _uiState.segment) return
        updateOnMain { it.copy(segment = segment) }
        queryAll()
    }

    fun setAgentFilter(agentId: String?) {
        updateOnMain { it.copy(agentFilter = agentId) }
        queryAll()
    }

    fun setModelFilter(model: String?) {
        updateOnMain { it.copy(modelFilter = model) }
        queryAll()
    }

    fun setProviderFilter(provider: String?) {
        updateOnMain { it.copy(providerFilter = provider) }
        queryAll()
    }

    fun setTrendMode(mode: TrendMode) {
        if (mode == _uiState.trendMode) return
        updateOnMain { it.copy(trendMode = mode) }
        queryTrend()
    }

    fun setBreakdownMode(mode: BreakdownMode) {
        if (mode == _uiState.breakdownMode) return
        updateOnMain { it.copy(breakdownMode = mode) }
        queryBreakdown()
    }

    fun loadMoreActivity() {
        if (_uiState.isLoadingMore || _uiState.isLoading) return
        _uiState.activityCursor?.let { queryActivity(it) }
    }

    fun setBudget(kind: String, limitMicros: Long) {
        val scope = if (kind == "cost_day") "project" else "agent"
        val scopeId = if (scope == "project") projectId else _uiState.agentFilter ?: return
        val payload = UsageFrames.BudgetsSetRequest(scope, scopeId, kind, if (limitMicros <= 0) null else limitMicros)
        val json = JSONObject().put("scope", scope).put("scopeId", scopeId).put("kind", kind)
        if (limitMicros > 0) json.put("limit", limitMicros)
        send("budgets.set", json)
    }

    private var pendingRunDetailTurnId: String? = null

    fun showRunDetail(turn: ActivityRow) {
        pendingRunDetailTurnId = turn.turnId
        val payload = JSONObject().put("turnId", turn.turnId)
        send("usage.turn", payload)
    }

    fun dismissRunDetail() {
        pendingRunDetailTurnId = null
        updateOnMain { it.copy(showRunDetail = false, runDetail = null) }
    }

    fun toggleFilterSheet() {
        updateOnMain { it.copy(showFilterSheet = !it.showFilterSheet) }
    }

    companion object {
        const val BRIDGE_HOST = "127.0.0.1"

        fun readBridgeConfig(context: Context?): Pair<Int, String> {
            return com.pocketagents.ui.readBridgeConfig(context)
        }

        @JvmStatic
        fun create(context: Context, segment: UsageSegment = UsageSegment.WEEK, agentFilter: String? = null, projectId: String = "default"): UsageViewModel =
            UsageViewModel(null, context, segment, agentFilter, projectId)

        @JvmStatic
        fun createForTest(bridgeClient: BridgeTransport): UsageViewModel =
            UsageViewModel(bridgeClient, null)
    }
}