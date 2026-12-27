package com.pocketagents.ui.nav

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * A Settings subpage another screen asked to open (e.g. the writing-assist sheet's
 * "Open Settings › Writing assist"). AppShell switches to the Settings tab and SettingsScreen
 * opens the page, then clears it. UI process only.
 */
object SettingsDeepLink {
    var page by mutableStateOf<String?>(null)
}
