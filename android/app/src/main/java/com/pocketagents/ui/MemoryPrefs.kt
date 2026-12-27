package com.pocketagents.ui

import android.content.Context
import android.content.SharedPreferences

/**
 * Persists pinned memory notes IDs across restarts.
 * Unit-testable on plain JVM (no-op when context is null).
 */
class MemoryPrefs private constructor(private val prefs: SharedPreferences?) {
    private val KEY = "pinned_note_ids"
    private var transientPinned = mutableSetOf<String>()

    fun getPinnedNotes(): Set<String> {
        if (prefs == null) return transientPinned.toSet()
        return prefs.getStringSet(KEY, emptySet()) ?: emptySet()
    }

    fun isPinned(noteId: String): Boolean {
        return getPinnedNotes().contains(noteId)
    }

    fun togglePin(noteId: String): Boolean {
        val current = getPinnedNotes().toMutableSet()
        val pinned = if (current.contains(noteId)) {
            current.remove(noteId)
            false
        } else {
            current.add(noteId)
            true
        }
        if (prefs == null) {
            transientPinned = current
        } else {
            prefs.edit().putStringSet(KEY, current).apply()
        }
        return pinned
    }

    fun setPinned(noteId: String, pinned: Boolean) {
        val current = getPinnedNotes().toMutableSet()
        if (pinned) current.add(noteId) else current.remove(noteId)
        if (prefs == null) {
            transientPinned = current
        } else {
            prefs.edit().putStringSet(KEY, current).apply()
        }
    }

    companion object {
        fun create(context: Context?): MemoryPrefs {
            return MemoryPrefs(context?.getSharedPreferences("MemoryPrefs", Context.MODE_PRIVATE))
        }

        fun createForTest(prefs: SharedPreferences? = null): MemoryPrefs {
            return MemoryPrefs(prefs)
        }
    }
}
