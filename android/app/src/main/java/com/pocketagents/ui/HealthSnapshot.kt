package com.pocketagents.ui

/** Runtime health numbers from `health.status`, shown on the status screen and in Diagnostics. */
data class HealthSnapshot(
    val supervisorRssBytes: Long = 0,
    val runtimeRssBytes: Long = 0,
    val dbSizeBytes: Long = 0,
    val walSizeBytes: Long = 0,
    val uptimeSec: Double = 0.0,
    val isPaused: Boolean = false,
    val lifecycleState: String = "ACTIVE",
    val crashHistory: List<String> = emptyList(),
)

object HealthScreenState {
    val SupervisorBudgetMb = 25.0
    val RuntimeBudgetMb = 150.0

    fun mb(bytes: Long): String = String.format("%.1f MB", bytes / 1_048_576.0)

    fun supervisorRssMb(snapshot: HealthSnapshot): Double = snapshot.supervisorRssBytes / 1_048_576.0

    fun runtimeRssMb(snapshot: HealthSnapshot): Double = snapshot.runtimeRssBytes / 1_048_576.0

    fun supervisorOverBudget(snapshot: HealthSnapshot): Boolean = supervisorRssMb(snapshot) > SupervisorBudgetMb

    fun runtimeOverBudget(snapshot: HealthSnapshot): Boolean = runtimeRssMb(snapshot) > RuntimeBudgetMb

    fun dbSizeMb(snapshot: HealthSnapshot): String = String.format("%.2f MB", snapshot.dbSizeBytes / 1_048_576.0)

    fun walSizeMb(snapshot: HealthSnapshot): String = String.format("%.2f MB", snapshot.walSizeBytes / 1_048_576.0)

    fun uptimeString(snapshot: HealthSnapshot): String {
        val secs = snapshot.uptimeSec.toLong()
        val h = secs / 3600
        val m = (secs % 3600) / 60
        val s = secs % 60
        return String.format("%02d:%02d:%02d", h, m, s)
    }
}
