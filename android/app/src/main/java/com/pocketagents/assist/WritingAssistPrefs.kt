package com.pocketagents.assist

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.view.accessibility.AccessibilityManager

/**
 * Settings › Writing assist, as stored on the phone. The model choice lives in the runtime
 * (`assist.model`); everything here is Android-side: whether the feature is on, which entry
 * points show, and the apps where the floating button stays hidden.
 *
 * The text selection menu entry is a manifest component ([AssistActivity] alias); it is
 * enabled only while the feature and the menu option are both on, so "off" really removes it
 * from every app's selection menu.
 */
class WritingAssistPrefs(private val context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    var enabled: Boolean
        get() = prefs.getBoolean(KEY_ENABLED, false)
        set(value) { prefs.edit().putBoolean(KEY_ENABLED, value).apply(); syncMenuComponent() }

    var menu: Boolean
        get() = prefs.getBoolean(KEY_MENU, true)
        set(value) { prefs.edit().putBoolean(KEY_MENU, value).apply(); syncMenuComponent() }

    var bubble: Boolean
        get() = prefs.getBoolean(KEY_BUBBLE, false)
        set(value) { prefs.edit().putBoolean(KEY_BUBBLE, value).apply() }

    /** Label of the model the runtime confirmed ("Nemotron Nano · Kilo"); null = no model yet. */
    var modelLabel: String?
        get() = prefs.getString(KEY_MODEL_LABEL, null)
        set(value) { prefs.edit().putString(KEY_MODEL_LABEL, value).apply() }

    /** The action the sheet runs as soon as it opens (the owner's last choice). */
    var lastAction: String
        get() = prefs.getString(KEY_LAST_ACTION, "improve") ?: "improve"
        set(value) { prefs.edit().putString(KEY_LAST_ACTION, value).apply() }

    var lastTone: String?
        get() = prefs.getString(KEY_LAST_TONE, null)
        set(value) { prefs.edit().putString(KEY_LAST_TONE, value).apply() }

    /** Packages where the floating button never shows (owner choices + defaults). */
    var hiddenPackages: Set<String>
        get() = prefs.getStringSet(KEY_HIDDEN, null) ?: DEFAULT_HIDDEN
        set(value) { prefs.edit().putStringSet(KEY_HIDDEN, value.toSet()).apply() }

    /** Apps the floating button was offered in, newest first (for Settings › Hidden in). */
    var seenPackages: List<String>
        get() = prefs.getString(KEY_SEEN, null)?.split('\n')?.filter { it.isNotBlank() }.orEmpty()
        set(value) { prefs.edit().putString(KEY_SEEN, value.take(MAX_SEEN).joinToString("\n")).apply() }

    fun noteSeen(pkg: String) {
        val list = seenPackages
        if (list.firstOrNull() == pkg) return
        seenPackages = listOf(pkg) + list.filter { it != pkg }
    }

    fun hide(pkg: String) { hiddenPackages = hiddenPackages + pkg }

    fun setHidden(pkg: String, hidden: Boolean) {
        hiddenPackages = if (hidden) hiddenPackages + pkg else hiddenPackages - pkg
    }

    fun buttonAllowedIn(pkg: String): Boolean = enabled && bubble && pkg !in hiddenPackages

    /** True when Android has our accessibility service switched on. */
    fun accessibilityServiceOn(): Boolean {
        val am = context.getSystemService(AccessibilityManager::class.java) ?: return false
        val mine = ComponentName(context, WritingAssistService::class.java)
        return am.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK).any {
            it.resolveInfo?.serviceInfo?.let { s -> ComponentName(s.packageName, s.name) } == mine
        }
    }

    fun syncMenuComponent() {
        val state = if (enabled && menu) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
        try {
            context.packageManager.setComponentEnabledSetting(
                ComponentName(context, MENU_ALIAS), state, PackageManager.DONT_KILL_APP,
            )
        } catch (_: Exception) { /* never fatal: the menu entry just keeps its last state */ }
    }

    companion object {
        const val FILE = "writing_assist"
        private const val KEY_ENABLED = "enabled"
        private const val KEY_MENU = "menu"
        private const val KEY_BUBBLE = "bubble"
        private const val KEY_MODEL_LABEL = "model_label"
        private const val KEY_HIDDEN = "hidden_packages"
        private const val KEY_SEEN = "seen_packages"
        private const val KEY_LAST_ACTION = "last_action"
        private const val KEY_LAST_TONE = "last_tone"
        private const val MAX_SEEN = 30
        const val MENU_ALIAS = "com.pocketagents.assist.ProcessTextAlias"

        /** Password managers and authenticators: hidden until the owner says otherwise. */
        val DEFAULT_HIDDEN = setOf(
            "com.x8bit.bitwarden", "com.onepassword.android", "com.lastpass.lpandroid", "com.dashlane",
            "keepass2android.keepass2android", "com.kunzisoft.keepass.free", "com.google.android.apps.authenticator2",
            "com.azure.authenticator", "com.authy.authy", "org.fedorahosted.freeotp", "com.beemdevelopment.aegis",
            "com.android.vending",
        )
    }
}
