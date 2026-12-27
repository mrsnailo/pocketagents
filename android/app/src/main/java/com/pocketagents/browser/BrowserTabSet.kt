package com.pocketagents.browser

/**
 * Tabs of one browser task: ordered pages with one active tab. Pure bookkeeping
 * (no WebView), so the executor's tab rules are JVM-testable. Tab ids are
 * `t1`, `t2`, … per task and never reused, so a stale id cannot hit a newer tab.
 * Not thread-safe: the executor only touches it on the main thread.
 */
class BrowserTabSet<T>(val maxTabs: Int = MAX_TABS_PER_TASK) {

    private val tabs = LinkedHashMap<String, T>()
    private var nextId = 1

    /** Id of the active tab, or null when the task has no tabs. */
    var activeId: String? = null
        private set

    /** Number of tabs opened over the task's life (popups included); grows only. */
    var openedCount: Int = 0
        private set

    val size: Int get() = tabs.size
    val isFull: Boolean get() = tabs.size >= maxTabs
    val ids: List<String> get() = tabs.keys.toList()
    val active: T? get() = activeId?.let { tabs[it] }

    operator fun get(tabId: String): T? = tabs[tabId]

    fun entries(): List<Pair<String, T>> = tabs.entries.map { it.key to it.value }

    /** The id the next [add] will use (lets a tab's clients know their id before it exists). */
    fun peekNextId(): String = "t$nextId"

    /** Add a tab; returns its id, or null at the cap. The first tab, or [activate], makes it active. */
    fun add(tab: T, activate: Boolean = true): String? {
        if (isFull) return null
        val id = "t${nextId++}"
        tabs[id] = tab
        openedCount++
        if (activate || activeId == null) activeId = id
        return id
    }

    /** Make [tabId] active; false when it does not exist. */
    fun switchTo(tabId: String): Boolean {
        if (!tabs.containsKey(tabId)) return false
        activeId = tabId
        return true
    }

    /** Replace a tab's value in place (keeps id, order and active state). */
    fun replace(tabId: String, tab: T): Boolean {
        if (!tabs.containsKey(tabId)) return false
        tabs[tabId] = tab
        return true
    }

    /**
     * Remove a tab and return it. Closing the active tab activates its right-hand
     * neighbour, else the left one (browser behaviour); the last tab leaves none.
     */
    fun remove(tabId: String): T? {
        if (!tabs.containsKey(tabId)) return null
        val order = tabs.keys.toList()
        val index = order.indexOf(tabId)
        val removed = tabs.remove(tabId)
        if (activeId == tabId) {
            activeId = order.getOrNull(index + 1) ?: order.getOrNull(index - 1)
        }
        return removed
    }

    /** Remove every tab (task close) and return them for teardown. */
    fun clear(): List<T> {
        val all = tabs.values.toList()
        tabs.clear()
        activeId = null
        return all
    }

    companion object {
        /** Tabs one task may hold at once (memory: every tab is a live WebView). */
        const val MAX_TABS_PER_TASK = 4
        /** WebViews the `:browser` process may hold across all tasks. */
        const val MAX_TOTAL_TABS = 6
    }
}
