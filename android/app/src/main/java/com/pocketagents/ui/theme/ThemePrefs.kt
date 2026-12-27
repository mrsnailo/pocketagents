package com.pocketagents.ui.theme

import android.content.Context
import android.content.SharedPreferences
import com.google.gson.Gson

const val PaDefaultAccent = "spruce"

enum class ThemeMode { DARK, LIGHT, SYSTEM }

data class ThemePrefs(
    val accentId: String = PaDefaultAccent,
    val mode: ThemeMode = ThemeMode.SYSTEM,
) {
    companion object {
        fun fromJson(json: String?): ThemePrefs {
            if (json.isNullOrBlank()) return ThemePrefs()
            return try {
                Gson().fromJson(json, ThemePrefs::class.java)?.sanitized() ?: ThemePrefs()
            } catch (_: Exception) {
                ThemePrefs()
            }
        }
    }

    fun sanitized(): ThemePrefs = copy(
        accentId = PaAccentSchemes[accentId]?.let { accentId } ?: PaDefaultAccent,
    )
}

class ThemePrefsStore(private val prefs: SharedPreferences?) {
    private val gson = Gson()
    private var transient = ThemePrefs()

    constructor(context: Context) : this(context.getSharedPreferences("pa_theme", Context.MODE_PRIVATE))

    fun load(): ThemePrefs {
        if (prefs == null) return transient
        val json = prefs.getString(KEY, null) ?: return transient
        val stored: ThemePrefs? = try { gson.fromJson(json, ThemePrefs::class.java) } catch (_: Exception) { null }
        return stored?.sanitized() ?: transient
    }

    fun save(value: ThemePrefs) {
        val sanitized = value.sanitized()
        transient = sanitized
        prefs?.edit()?.putString(KEY, gson.toJson(sanitized))?.apply()
    }

    companion object {
        const val KEY = "pa_theme_prefs_v1"
    }
}