package com.pocketagents.ui.usage

import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * Segmented range for the dashboard (Today / 7D / 30D / 90D).
 */
enum class UsageSegment(val label: String, val days: Int) {
    TODAY("Today", 1),
    WEEK("7D", 7),
    MONTH("30D", 30),
    QUARTER("90D", 90);

    companion object {
        fun fromDays(days: Int): UsageSegment = values().first { it.days == days }
    }
}

/** KPI metric with delta and sparkline. */
data class KpiMetric(
    val label: String,
    val value: String,
    val delta: String,
    val deltaPositive: Boolean,
    val sparkline: List<Float>,
    val subtitle: String = "",
    /** Replaces the sparkline in the footer row, e.g. "6.6 / turn". */
    val trailing: String? = null,
)

/** Trend bar entry for the Trend card. */
data class TrendBar(
    val bucket: String,
    val inValue: Float,
    val outValue: Float,
    val label: String,
    val costUsd: Double = 0.0,
)

/** Ranked row for the Breakdown card. */
data class BreakdownRow(
    val key: String,
    val value: Float,
    val share: Float,
    val label: String,
)

/** Budget status for the Limits card. */
data class BudgetStatus(
    val spendTodayUsd: Double,
    val dailyLimitUsd: Double?,
    val spendMonthUsd: Double,
    val isHardCapExceeded: Boolean,
    val perTurnTokenBudget: Long = 0,
)

/** Activity table row (one per turn). */
data class ActivityRow(
    val turnId: String,
    val agentId: String,
    val agentName: String,
    val timeAgo: String,
    val model: String,
    val provider: String,
    val tokensIn: Long,
    val tokensOut: Long,
    val costUsd: Double,
    val isFree: Boolean,
    val ok: Boolean,
    val stopReason: String?,
    val goal: String? = null,
    val lastTs: Long = 0,
)

/** Run detail sheet payload (from usage.turn). */
data class RunDetail(
    val turnId: String,
    val agentName: String,
    val model: String,
    val provider: String,
    val inputTokens: Long,
    val outputTokens: Long,
    val cachedTokens: Long,
    val costUsd: Double,
    val requestCount: Int,
    val avgLatencyMs: Long,
    val rounds: List<RunRound>,
    val agentId: String = "",
    val sessionId: String = "",
    val goal: String? = null,
    /** "Today, 12:55" / "3 days ago, 09:10" from the turn's last request. */
    val whenLabel: String = "",
    val isFree: Boolean = false,
)

data class RunRound(
    val round: Int,
    val purpose: String,
    val tokensIn: Long,
    val tokensOut: Long,
    val costUsd: Double,
    val latencyMs: Long,
    val ok: Boolean,
    val stopReason: String?,
    val estimated: Boolean = false,
)

/** UI state for the Usage screen. */
data class UsageUiState(
    val segment: UsageSegment = UsageSegment.WEEK,
    val agentFilter: String? = null,
    val modelFilter: String? = null,
    val providerFilter: String? = null,
    val kpiMetrics: List<KpiMetric> = emptyList(),
    val trendBars: List<TrendBar> = emptyList(),
    val trendMode: TrendMode = TrendMode.TOKENS,
    val breakdownRows: List<BreakdownRow> = emptyList(),
    val breakdownMode: BreakdownMode = BreakdownMode.AGENT,
    val budgetStatus: BudgetStatus = BudgetStatus(0.0, null, 0.0, false),
    val activityRows: List<ActivityRow> = emptyList(),
    val activityHasMore: Boolean = false,
    val activityCursor: String? = null,
    val isLoading: Boolean = false,
    val isLoadingMore: Boolean = false,
    val error: String? = null,
    val runDetail: RunDetail? = null,
    val showRunDetail: Boolean = false,
    val showFilterSheet: Boolean = false,
    val agentOptions: Map<String, String> = emptyMap(),
    val modelOptions: List<String> = emptyList(),
    val providerOptions: List<String> = emptyList(),
    val connected: Boolean = false,
)

enum class TrendMode(val label: String) {
    TOKENS("Tokens"),
    COST("Cost"),
}

enum class BreakdownMode(val label: String) {
    AGENT("Agent"),
    MODEL("Model"),
    PROVIDER("Provider"),
}

/** Bridge request/response helpers (mirror runtime frames). */
object UsageFrames {
    data class UsageQueryV2(
        val range: Any = "7d",
        val groupBy: String? = null,
        val filter: Filter? = null,
    )

    data class Filter(
        val agentId: String? = null,
        val provider: String? = null,
        val model: String? = null,
        val projectId: String? = null,
        val purpose: String? = null,
    ) {
        fun toJson(): JSONObject = JSONObject().apply {
            agentId?.let { put("agentId", it) }
            provider?.let { put("provider", it) }
            model?.let { put("model", it) }
            projectId?.let { put("projectId", it) }
            purpose?.let { put("purpose", it) }
        }
    }

    data class UsageTurnsQuery(
        val range: Range? = null,
        val filter: Filter? = null,
        val cursor: String? = null,
        val limit: Int = 50,
    )

    data class Range(
        val from: Long,
        val to: Long,
    )

    data class UsageTurnsResult(
        val rows: List<UsageTurnSummaryRow> = emptyList(),
        val nextCursor: String? = null,
        val error: String? = null,
    )

    data class UsageTurnSummaryRow(
        val turnId: String,
        val agentId: String,
        val agentName: String,
        val sessionId: String,
        val provider: String,
        val model: String,
        val requestCount: Int,
        val tokensIn: Long,
        val tokensOut: Long,
        val tokensCached: Long,
        val costUsd: Double,
        val freeCount: Int,
        val estimatedCount: Int,
        val ok: Int,
        val stopReason: String? = null,
        val errorCode: String? = null,
        val latencyMs: Long,
        val lastTs: Long,
    )

    data class BudgetRow(
        val scope: String,
        val scopeId: String,
        val kind: String,
        val limitValue: Long,
        val updatedAt: Long,
    )

    data class BudgetsListResult(
        val rows: List<BudgetRow> = emptyList(),
    )

    data class BudgetsSetRequest(
        val scope: String,
        val scopeId: String,
        val kind: String,
        val limit: Long? = null,
    )

    data class BudgetsSetResult(
        val ok: Boolean,
        val removed: Boolean = false,
        val row: BudgetRow? = null,
        val requestId: String? = null,
        val reason: String? = null,
    )
}

/** Date formatting helper. */
object UsageFormat {
    fun timeAgo(ts: Long): String {
        val today = java.time.LocalDate.now()
        val date = java.time.Instant.ofEpochMilli(ts).atZone(java.time.ZoneId.systemDefault())
        val days = java.time.temporal.ChronoUnit.DAYS.between(date.toLocalDate(), today)
        return when (days) {
            0L -> date.format(java.time.format.DateTimeFormatter.ofPattern("HH:mm"))
            1L -> "Yest."
            else -> "${days}d"
        }
    }

    fun currency(usd: Double): String {
        return if (usd <= 0) "$0.00"
        else if (usd < 0.01) "<$0.01"
        else String.format(java.util.Locale.US, "$%.2f", usd)
    }

    fun tokenCount(n: Long): String {
        return if (n >= 1_000_000) String.format(java.util.Locale.US, if (n >= 10_000_000) "%.0fM" else "%.1fM", n / 1_000_000.0)
        else if (n >= 1_000) String.format(java.util.Locale.US, if (n >= 100_000) "%.0fK" else "%.1fK", n / 1_000.0)
        else n.toString()
    }

    /** Run-sheet time: "Today, 12:55" or "3 days ago, 09:10". */
    fun runWhen(ts: Long): String {
        if (ts <= 0) return ""
        val date = java.time.Instant.ofEpochMilli(ts).atZone(java.time.ZoneId.systemDefault())
        val days = java.time.temporal.ChronoUnit.DAYS.between(date.toLocalDate(), java.time.LocalDate.now())
        val time = date.format(java.time.format.DateTimeFormatter.ofPattern("HH:mm"))
        return when (days) { 0L -> "Today, $time"; 1L -> "Yesterday, $time"; else -> "$days days ago, $time" }
    }

    fun seconds(ms: Long): String = String.format(java.util.Locale.US, "%.1fs", ms / 1000.0)

    fun deltaString(current: Double, previous: Double): Pair<String, Boolean> {
        if (previous <= 0) return Pair("", false)
        val diff = current - previous
        val pct = Math.round(diff / previous * 100)
        val sign = if (diff >= 0) "+" else ""
        return Pair("$sign$pct%", diff >= 0)
    }
}