package com.pocketagents.connections

import android.Manifest
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.database.Cursor
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Instances
import android.util.Log
import com.pocketagents.bridge.BridgeTransport
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.Executor

/**
 * The owner's switches for the phone calendar (Settings › Connections › Calendar). Kept in
 * the app only: a paired computer cannot change them.
 */
object CalendarPrefs {
    private const val FILE = "connections"
    private const val KEY_READ = "calendar_read"
    private const val KEY_WRITE = "calendar_write"

    data class State(val read: Boolean, val write: Boolean)

    fun get(context: Context): State {
        val p = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
        val read = p.getBoolean(KEY_READ, false)
        return State(read, read && p.getBoolean(KEY_WRITE, false))
    }

    fun set(context: Context, state: State) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_READ, state.read)
            .putBoolean(KEY_WRITE, state.read && state.write)
            .apply()
    }
}

/** A time the runtime sent: epoch millis, and whether it was a date (all-day). */
data class CalendarTime(val millis: Long, val allDay: Boolean)

/**
 * Dates and times between the agent's text and the calendar provider. Pure, so it is tested
 * without a provider. All-day events are stored at UTC midnight, as the provider requires;
 * their end is exclusive in the provider and inclusive for the agent.
 */
object CalendarTimes {
    private val DATE = Regex("^\\d{4}-\\d{2}-\\d{2}$")
    private val OFFSET = Regex("(Z|[+-]\\d{2}:\\d{2})$")
    private val MINUTES: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm")
    const val DAY_MS = 86_400_000L

    /** [value] as stored in an event. Dates are UTC midnight; times without an offset are in [zone]. */
    fun parse(value: String, zone: ZoneId): CalendarTime? = runCatching {
        val v = value.trim()
        when {
            DATE.matches(v) -> CalendarTime(LocalDate.parse(v).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(), true)
            OFFSET.containsMatchIn(v) -> CalendarTime(OffsetDateTime.parse(v).toInstant().toEpochMilli(), false)
            else -> CalendarTime(LocalDateTime.parse(v).atZone(zone).toInstant().toEpochMilli(), false)
        }
    }.getOrNull()

    /** [value] as a point on the phone's clock, for a search range: a date is local midnight. */
    fun parseRangePoint(value: String, zone: ZoneId): Long? {
        val v = value.trim()
        if (DATE.matches(v)) return runCatching { LocalDate.parse(v).atStartOfDay(zone).toInstant().toEpochMilli() }.getOrNull()
        return parse(v, zone)?.millis
    }

    /** The search range: from (default now), to (default 7 days on; a date means the end of that day). At most a year. */
    fun range(from: String?, to: String?, zone: ZoneId, now: Long): Pair<Long, Long>? {
        val start = if (from.isNullOrBlank()) now else parseRangePoint(from, zone) ?: return null
        var end = if (to.isNullOrBlank()) start + 7 * DAY_MS else parseRangePoint(to, zone) ?: return null
        if (!to.isNullOrBlank() && DATE.matches(to.trim())) end += DAY_MS
        if (end <= start) return null
        return start to minOf(end, start + 366 * DAY_MS)
    }

    fun format(millis: Long, allDay: Boolean, zone: ZoneId): String =
        if (allDay) Instant.ofEpochMilli(millis).atZone(ZoneOffset.UTC).toLocalDate().toString()
        else Instant.ofEpochMilli(millis).atZone(zone).toLocalDateTime().format(MINUTES)

    /** End for the agent: all-day ends are shown as the last day, not the day after. */
    fun formatEnd(millis: Long, allDay: Boolean, zone: ZoneId): String =
        format(if (allDay) millis - DAY_MS else millis, allDay, zone)

    /** Start and end to store. A missing end is one hour on, or the same day for all-day. */
    fun span(start: CalendarTime, end: CalendarTime?): Pair<Long, Long>? {
        if (end != null && end.allDay != start.allDay) return null
        val stop = when {
            end == null -> start.millis + if (start.allDay) DAY_MS else 3_600_000L
            start.allDay -> end.millis + DAY_MS
            else -> end.millis
        }
        return if (stop > start.millis) start.millis to stop else null
    }
}

/**
 * Answers the runtime's `calendar.request` frames from Android's calendar provider (roadmap R3).
 * The runtime asks the owner before every change; this checks the owner's switches and the
 * Android permission before every request, so neither can be skipped from the runtime side.
 */
class CalendarHost(
    private val context: Context,
    private val io: Executor,
    private val zone: () -> ZoneId = { ZoneId.systemDefault() },
) {
    fun attach(client: BridgeTransport) {
        client.send("calendar.attach", JSONObject())
    }

    /** Handle `calendar.request`. Returns true when the frame was one. */
    fun handleFrame(client: BridgeTransport, type: String, payload: JSONObject): Boolean {
        if (type == "calendar.attached") return true
        if (type != "calendar.request") return false
        val requestId = payload.optString("requestId", "")
        val op = payload.optString("op", "")
        val args = payload.optJSONObject("args") ?: JSONObject()
        io.execute {
            val reply = JSONObject().put("requestId", requestId)
            try {
                reply.put("data", run(op, args)).put("ok", true)
            } catch (e: CalendarError) {
                reply.put("ok", false).put("error", e.code)
            } catch (e: SecurityException) {
                reply.put("ok", false).put("error", "CALENDAR_PERMISSION_NEEDED")
            } catch (e: Exception) {
                Log.w(TAG, "Calendar request failed: ${e.javaClass.simpleName}")
                reply.put("ok", false).put("error", "CALENDAR_FAILED")
            }
            client.send("calendar.result", reply)
        }
        return true
    }

    private class CalendarError(val code: String) : Exception(code)

    private fun granted(permission: String) =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun run(op: String, args: JSONObject): JSONObject {
        val prefs = CalendarPrefs.get(context)
        if (!prefs.read) throw CalendarError("CALENDAR_OFF")
        if (!granted(Manifest.permission.READ_CALENDAR)) throw CalendarError("CALENDAR_PERMISSION_NEEDED")
        val writes = op == "create" || op == "update" || op == "delete" || (op == "get" && args.optBoolean("forWrite"))
        if (writes) {
            if (!prefs.write) throw CalendarError("CALENDAR_WRITE_OFF")
            if (!granted(Manifest.permission.WRITE_CALENDAR)) throw CalendarError("CALENDAR_PERMISSION_NEEDED")
        }
        val resolver = context.contentResolver
        return when (op) {
            "events" -> events(resolver, args)
            "get" -> JSONObject().put("event", eventJson(loadEvent(resolver, id(args), forWrite = writes)))
            "create" -> create(resolver, args)
            "update" -> update(resolver, args)
            "delete" -> {
                val event = loadEvent(resolver, id(args), forWrite = true)
                resolver.delete(ContentUris.withAppendedId(Events.CONTENT_URI, event.id), null, null)
                JSONObject().put("event", eventJson(event))
            }
            else -> throw CalendarError("CALENDAR_FAILED")
        }
    }

    private fun id(args: JSONObject): Long =
        args.optString("id").toLongOrNull() ?: throw CalendarError("CALENDAR_EVENT_NOT_FOUND")

    private fun time(args: JSONObject, key: String): CalendarTime? {
        val v = args.optString(key, "").takeIf { it.isNotBlank() } ?: return null
        return CalendarTimes.parse(v, zone()) ?: throw CalendarError("CALENDAR_TIME_INVALID")
    }

    private data class Event(
        val id: Long,
        val title: String,
        val start: Long,
        val end: Long,
        val allDay: Boolean,
        val location: String,
        val description: String,
        val calendar: String,
        val repeating: Boolean,
    )

    private fun eventJson(e: Event): JSONObject {
        val z = zone()
        return JSONObject()
            .put("id", e.id.toString())
            .put("title", e.title)
            .put("start", CalendarTimes.format(e.start, e.allDay, z))
            .put("end", CalendarTimes.formatEnd(e.end, e.allDay, z))
            .put("allDay", e.allDay)
            .apply {
                if (e.location.isNotBlank()) put("location", e.location.take(300))
                if (e.description.isNotBlank()) put("description", e.description.take(DESCRIPTION_OUT))
                if (e.calendar.isNotBlank()) put("calendar", e.calendar)
                if (e.repeating) put("repeating", true)
            }
    }

    private fun events(resolver: ContentResolver, args: JSONObject): JSONObject {
        val z = zone()
        val (from, to) = CalendarTimes.range(args.optString("from", ""), args.optString("to", ""), z, System.currentTimeMillis())
            ?: throw CalendarError("CALENDAR_TIME_INVALID")
        val query = args.optString("query", "").trim().lowercase()
        val limit = args.optInt("limit", 20).coerceIn(1, 50)
        val uri = Instances.CONTENT_URI.buildUpon().also {
            ContentUris.appendId(it, from)
            ContentUris.appendId(it, to)
        }.build()
        val projection = arrayOf(
            Instances.EVENT_ID, Instances.TITLE, Instances.BEGIN, Instances.END, Instances.ALL_DAY,
            Instances.EVENT_LOCATION, Instances.DESCRIPTION, Instances.CALENDAR_DISPLAY_NAME, Instances.RRULE,
        )
        val found = mutableListOf<Event>()
        var more = false
        resolver.query(uri, projection, "${Instances.VISIBLE} = 1", null, "${Instances.BEGIN} ASC")?.use { c ->
            while (c.moveToNext()) {
                val e = Event(
                    id = c.getLong(0), title = c.str(1), start = c.getLong(2), end = c.getLong(3), allDay = c.getInt(4) == 1,
                    location = c.str(5), description = c.str(6), calendar = c.str(7), repeating = c.str(8).isNotBlank(),
                )
                if (query.isNotEmpty() && listOf(e.title, e.location, e.description).none { it.lowercase().contains(query) }) continue
                if (found.size == limit) { more = true; break }
                found.add(e)
            }
        }
        return JSONObject()
            .put("events", JSONArray().apply { found.forEach { put(eventJson(it)) } })
            .put("from", CalendarTimes.format(from, false, z))
            .put("to", CalendarTimes.format(to, false, z))
            .put("timeZone", z.id)
            .apply { if (more) put("more", true) }
    }

    private fun loadEvent(resolver: ContentResolver, id: Long, forWrite: Boolean): Event {
        val projection = arrayOf(
            Events._ID, Events.TITLE, Events.DTSTART, Events.DTEND, Events.ALL_DAY, Events.EVENT_LOCATION,
            Events.DESCRIPTION, Events.CALENDAR_DISPLAY_NAME, Events.RRULE, Events.CALENDAR_ACCESS_LEVEL, Events.DURATION,
        )
        resolver.query(ContentUris.withAppendedId(Events.CONTENT_URI, id), projection, "${Events.DELETED} = 0", null, null)?.use { c ->
            if (!c.moveToFirst()) throw CalendarError("CALENDAR_EVENT_NOT_FOUND")
            val repeating = c.str(8).isNotBlank()
            if (forWrite) {
                if (repeating || c.str(10).isNotBlank()) throw CalendarError("CALENDAR_RECURRING_UNSUPPORTED")
                if (c.getInt(9) < Calendars.CAL_ACCESS_CONTRIBUTOR) throw CalendarError("CALENDAR_READ_ONLY")
            }
            val start = c.getLong(2)
            return Event(
                id = c.getLong(0), title = c.str(1), start = start, end = if (c.isNull(3)) start else c.getLong(3),
                allDay = c.getInt(4) == 1, location = c.str(5), description = c.str(6), calendar = c.str(7), repeating = repeating,
            )
        }
        throw CalendarError("CALENDAR_EVENT_NOT_FOUND")
    }

    /** The calendar new events go to: the named one, else the phone's primary, else the first writable. */
    private fun writableCalendar(resolver: ContentResolver, name: String?): Pair<Long, String> {
        val projection = arrayOf(Calendars._ID, Calendars.CALENDAR_DISPLAY_NAME, Calendars.IS_PRIMARY)
        val rows = mutableListOf<Triple<Long, String, Boolean>>()
        resolver.query(
            Calendars.CONTENT_URI, projection,
            "${Calendars.VISIBLE} = 1 AND ${Calendars.CALENDAR_ACCESS_LEVEL} >= ${Calendars.CAL_ACCESS_CONTRIBUTOR}", null, null,
        )?.use { c -> while (c.moveToNext()) rows.add(Triple(c.getLong(0), c.str(1), c.getInt(2) == 1)) }
        val pick = (if (!name.isNullOrBlank()) rows.firstOrNull { it.second.equals(name.trim(), ignoreCase = true) } else null)
            ?: rows.firstOrNull { it.third } ?: rows.firstOrNull() ?: throw CalendarError("CALENDAR_NO_WRITABLE_CALENDAR")
        return pick.first to pick.second
    }

    private fun create(resolver: ContentResolver, args: JSONObject): JSONObject {
        val start = time(args, "start") ?: throw CalendarError("CALENDAR_TIME_INVALID")
        val (from, to) = CalendarTimes.span(start, time(args, "end")) ?: throw CalendarError("CALENDAR_TIME_INVALID")
        val (calendarId, calendarName) = writableCalendar(resolver, args.optString("calendar", "").ifBlank { null })
        val values = ContentValues().apply {
            put(Events.CALENDAR_ID, calendarId)
            put(Events.TITLE, args.optString("title"))
            put(Events.DTSTART, from)
            put(Events.DTEND, to)
            put(Events.ALL_DAY, if (start.allDay) 1 else 0)
            put(Events.EVENT_TIMEZONE, if (start.allDay) "UTC" else zone().id)
            args.optString("location", "").takeIf { it.isNotBlank() }?.let { put(Events.EVENT_LOCATION, it) }
            args.optString("description", "").takeIf { it.isNotBlank() }?.let { put(Events.DESCRIPTION, it) }
        }
        val uri = resolver.insert(Events.CONTENT_URI, values) ?: throw CalendarError("CALENDAR_FAILED")
        val event = Event(
            id = ContentUris.parseId(uri), title = args.optString("title"), start = from, end = to, allDay = start.allDay,
            location = args.optString("location", ""), description = args.optString("description", ""), calendar = calendarName, repeating = false,
        )
        return JSONObject().put("event", eventJson(event))
    }

    private fun update(resolver: ContentResolver, args: JSONObject): JSONObject {
        val old = loadEvent(resolver, id(args), forWrite = true)
        val newStart = time(args, "start")
        val newEnd = time(args, "end")
        val values = ContentValues()
        var updated = old
        if (newStart != null || newEnd != null) {
            val allDay = newStart?.allDay ?: newEnd?.allDay ?: old.allDay
            val start = newStart ?: CalendarTime(old.start, old.allDay)
            if (start.allDay != allDay) throw CalendarError("CALENDAR_TIME_INVALID")
            // A new start without an end keeps the event's length.
            val end = newEnd ?: CalendarTime(
                if (allDay) start.millis + (old.end - old.start) - CalendarTimes.DAY_MS else start.millis + (old.end - old.start),
                allDay,
            )
            val (from, to) = CalendarTimes.span(start, end) ?: throw CalendarError("CALENDAR_TIME_INVALID")
            values.put(Events.DTSTART, from)
            values.put(Events.DTEND, to)
            values.put(Events.ALL_DAY, if (allDay) 1 else 0)
            values.put(Events.EVENT_TIMEZONE, if (allDay) "UTC" else zone().id)
            updated = updated.copy(start = from, end = to, allDay = allDay)
        }
        if (args.has("title")) { values.put(Events.TITLE, args.optString("title")); updated = updated.copy(title = args.optString("title")) }
        if (args.has("location")) { values.put(Events.EVENT_LOCATION, args.optString("location")); updated = updated.copy(location = args.optString("location")) }
        if (args.has("description")) { values.put(Events.DESCRIPTION, args.optString("description")); updated = updated.copy(description = args.optString("description")) }
        if (values.size() > 0) resolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, old.id), values, null, null)
        return JSONObject().put("event", eventJson(updated))
    }

    private fun Cursor.str(index: Int): String = if (isNull(index)) "" else getString(index) ?: ""

    companion object {
        private const val TAG = "CalendarHost"
        private const val DESCRIPTION_OUT = 1_000
    }
}
