package com.pocketagents.ui

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

fun formatConversationTime(ms: Long, nowMillis: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): String {
    if (ms <= 0) return "—"
    val date = Instant.ofEpochMilli(ms).atZone(zone)
    val today = Instant.ofEpochMilli(nowMillis).atZone(zone).toLocalDate()
    return when (date.toLocalDate()) {
        today -> date.format(DateTimeFormatter.ofPattern("HH:mm", Locale.US))
        today.minusDays(1) -> "YDAY"
        else -> date.format(DateTimeFormatter.ofPattern("EEE", Locale.US)).uppercase(Locale.US)
    }
}

fun formatWakeTime(ms: Long?): String = ms?.let {
    Instant.ofEpochMilli(it).atZone(ZoneId.systemDefault()).format(DateTimeFormatter.ofPattern("HH:mm", Locale.US))
} ?: "—"

fun formatWakeCountdown(nextWakeAt: Long?, nowMillis: Long): String {
    if (nextWakeAt == null) return "—:—:—"
    val seconds = ((nextWakeAt - nowMillis).coerceAtLeast(0) / 1000)
    return String.format(Locale.US, "%d:%02d:%02d", seconds / 3600, seconds / 60 % 60, seconds % 60)
}
