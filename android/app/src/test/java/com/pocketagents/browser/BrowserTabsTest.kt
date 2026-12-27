package com.pocketagents.browser

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File

/** Tab bookkeeping, scope/popup rules, Space profile naming and the page scripts' new entry points. */
@OptIn(ExperimentalCoroutinesApi::class)
class BrowserTabsTest {

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    // --- BrowserTabSet ---

    @Test
    fun firstTabIsActiveAndIdsCountUpWithoutReuse() {
        val tabs = BrowserTabSet<String>()
        assertNull(tabs.activeId)
        assertEquals("t1", tabs.peekNextId())
        assertEquals("t1", tabs.add("a"))
        assertEquals("t1", tabs.activeId)
        assertEquals("t2", tabs.add("b"))
        assertEquals("t2", tabs.activeId)
        tabs.remove("t2")
        assertEquals("t3", tabs.add("c"), "a closed tab's id is never reused")
        assertEquals(listOf("t1", "t3"), tabs.ids)
        assertEquals(3, tabs.openedCount)
    }

    @Test
    fun addCanKeepTheCurrentTabActive() {
        val tabs = BrowserTabSet<String>()
        tabs.add("a")
        tabs.add("b", activate = false)
        assertEquals("t1", tabs.activeId)
        assertEquals("a", tabs.active)
    }

    @Test
    fun capRefusesExtraTabs() {
        val tabs = BrowserTabSet<String>(maxTabs = BrowserTabSet.MAX_TABS_PER_TASK)
        repeat(BrowserTabSet.MAX_TABS_PER_TASK) { assertTrue(tabs.add("p$it") != null) }
        assertTrue(tabs.isFull)
        assertNull(tabs.add("extra"))
        assertEquals(BrowserTabSet.MAX_TABS_PER_TASK, tabs.size)
        assertTrue(BrowserTabSet.MAX_TOTAL_TABS >= BrowserTabSet.MAX_TABS_PER_TASK)
    }

    @Test
    fun switchOnlyToExistingTabs() {
        val tabs = BrowserTabSet<String>()
        tabs.add("a")
        tabs.add("b")
        assertTrue(tabs.switchTo("t1"))
        assertEquals("a", tabs.active)
        assertFalse(tabs.switchTo("t9"))
        assertEquals("t1", tabs.activeId)
    }

    @Test
    fun closingTheActiveTabActivatesItsRightNeighbourElseLeft() {
        val tabs = BrowserTabSet<String>()
        tabs.add("a"); tabs.add("b"); tabs.add("c")
        tabs.switchTo("t2")
        assertEquals("b", tabs.remove("t2"))
        assertEquals("t3", tabs.activeId)
        assertEquals("c", tabs.remove("t3"))
        assertEquals("t1", tabs.activeId)
        assertEquals("a", tabs.remove("t1"))
        assertNull(tabs.activeId)
        assertNull(tabs.remove("t1"))
    }

    @Test
    fun closingABackgroundTabKeepsTheActiveOne() {
        val tabs = BrowserTabSet<String>()
        tabs.add("a"); tabs.add("b")
        tabs.remove("t1")
        assertEquals("t2", tabs.activeId)
    }

    @Test
    fun clearReturnsEveryTabForTeardown() {
        val tabs = BrowserTabSet<String>()
        tabs.add("a"); tabs.add("b")
        assertEquals(listOf("a", "b"), tabs.clear())
        assertEquals(0, tabs.size)
        assertNull(tabs.activeId)
    }

    @Test
    fun replaceKeepsIdAndActiveState() {
        val tabs = BrowserTabSet<String>()
        tabs.add("a")
        assertTrue(tabs.replace("t1", "a2"))
        assertEquals("a2", tabs.active)
        assertFalse(tabs.replace("t5", "x"))
    }

    // --- Executor rules ---

    @Test
    fun hostInScopeMatchesDomainsAndSubdomainsOnly() {
        val domains = setOf("example.com")
        assertTrue(WebViewExecutor.hostInScope("example.com", domains))
        assertTrue(WebViewExecutor.hostInScope("www.example.com", domains))
        assertTrue(WebViewExecutor.hostInScope("Shop.Example.com", domains))
        assertFalse(WebViewExecutor.hostInScope("badexample.com", domains))
        assertFalse(WebViewExecutor.hostInScope("example.com.evil.io", domains))
        assertFalse(WebViewExecutor.hostInScope("example.com", emptySet()))
        assertFalse(WebViewExecutor.hostInScope("example.com", setOf("")))
    }

    @Test
    fun popupsNeedAGestureOrARecentAgentAct() {
        val now = 100_000L
        assertTrue(WebViewExecutor.popupAllowed(isUserGesture = true, lastActAt = null, now = now))
        assertTrue(WebViewExecutor.popupAllowed(false, now - 500, now))
        assertTrue(WebViewExecutor.popupAllowed(false, now - WebViewExecutor.POPUP_AFTER_ACT_MS, now))
        assertFalse(WebViewExecutor.popupAllowed(false, now - WebViewExecutor.POPUP_AFTER_ACT_MS - 1, now))
        assertFalse(WebViewExecutor.popupAllowed(false, null, now))
        assertFalse(WebViewExecutor.popupAllowed(false, now + 10, now))
    }

    @Test
    fun tabLineMarksTheActiveTabAndHidesQueries() {
        assertEquals("* t2 Results — https://example.com/search", WebViewExecutor.tabLine("t2", "Results", "https://example.com/search?q=secret", true))
        assertEquals("  t1 (untitled) — about:blank", WebViewExecutor.tabLine("t1", " ", "", false))
        assertEquals("  t3 (untitled) — about:blank", WebViewExecutor.tabLine("t3", "", "about:blank", false))
    }

    // --- Supervisor registry ---

    private fun registryWithTask(): BrowserTaskRegistry {
        val registry = BrowserTaskRegistry(now = { 1_000L })
        registry.apply(JSONObject().apply {
            put("taskId", "task-1")
            put("op", "open")
            put("domains", JSONArray(listOf("example.com")))
            put("expiresAt", 0L)
            put("approvalId", "ap-1")
            put("status", "active")
            put("httpHosts", JSONArray())
        })
        return registry
    }

    @Test
    fun tabActionsNeedTheTaskApprovalAndAnInScopeUrl() {
        val registry = registryWithTask()
        val list = BrowserAction("a1", "tab", taskId = "task-1", options = JSONObject().put("op", "list"))
        assertEquals("APPROVAL_REQUIRED", registry.check(list, null))
        assertNull(registry.check(list.copy(approvalId = "ap-1"), null))
        val newInScope = BrowserAction("a2", "tab", taskId = "task-1", url = "https://shop.example.com/x", approvalId = "ap-1")
        assertNull(registry.check(newInScope, null))
        val newOutOfScope = newInScope.copy(actionId = "a3", url = "https://evil.io/")
        assertEquals("OUT_OF_SCOPE", registry.check(newOutOfScope, null))
    }

    // --- Spaces ---

    @Test
    fun profileNamesPerSpace() {
        assertEquals("owner", SpaceManager.profileName("owner", null))
        assertEquals("agent-research_scout", SpaceManager.profileName("agent", "research scout"))
        assertEquals("ephemeral-task-1", SpaceManager.profileName("ephemeral", "task-1"))
        assertEquals("ephemeral-unknown", SpaceManager.profileName("ephemeral", null))
        assertTrue(SpaceManager.profileName("agent", "x".repeat(200)).length <= "agent-".length + 64)
    }

    @Test
    fun ephemeralCloseDeletesTheProfileItCreated() = runTest {
        val deleted = mutableListOf<String>()
        val sm = SpaceManager(null, multiProfileSupported = true, deleteProfile = { deleted.add(it); true })
        sm.markEphemeral("task-1", "task-1")
        // The profile WebView used is `ephemeral-<key>`; deleting the bare key left it behind.
        assertEquals("ephemeral-task-1", sm.ephemeralProfileFor("task-1"))
        sm.deleteEphemeralProfile("task-1")
        assertEquals(listOf("ephemeral-task-1"), deleted)
        assertNull(sm.ephemeralProfileFor("task-1"))
    }

    @Test
    fun ephemeralCloseWithoutMarkStillDeletesByKey() = runTest {
        val deleted = mutableListOf<String>()
        val sm = SpaceManager(null, multiProfileSupported = true, deleteProfile = { deleted.add(it); true })
        sm.deleteEphemeralProfile("task-9", "task-9")
        assertEquals(listOf("ephemeral-task-9"), deleted)
    }

    @Test
    fun profileStillInUseIsRetried() = runTest {
        var calls = 0
        val sm = SpaceManager(null, multiProfileSupported = true, deleteProfile = {
            calls++
            if (calls < 3) throw IllegalStateException("profile in use") else true
        })
        assertTrue(sm.deleteWithRetry("ephemeral-task-1"))
        assertEquals(3, calls)
    }

    @Test
    fun retriesAreBounded() = runTest {
        var calls = 0
        val sm = SpaceManager(null, multiProfileSupported = true, deleteProfile = { calls++; throw IllegalStateException("in use") })
        assertFalse(sm.deleteWithRetry("ephemeral-task-1"))
        assertEquals(SpaceManager.DELETE_ATTEMPTS, calls)
    }

    @Test
    fun cleanupAllDeletesProfileNamesNotTaskIds() = runTest {
        val deleted = mutableListOf<String>()
        val sm = SpaceManager(null, multiProfileSupported = true, deleteProfile = { deleted.add(it); true })
        sm.markEphemeral("task-1", "task-1")
        sm.markEphemeral("task-2", "task-2")
        sm.cleanupAll()
        assertEquals(setOf("ephemeral-task-1", "ephemeral-task-2"), deleted.toSet())
    }

    @Test
    fun unsupportedMultiProfileDeletesNothing() = runTest {
        val deleted = mutableListOf<String>()
        val sm = SpaceManager(null, multiProfileSupported = false, deleteProfile = { deleted.add(it); true })
        sm.markEphemeral("task-1", "task-1")
        sm.deleteEphemeralProfile("task-1")
        assertTrue(deleted.isEmpty())
    }

    // --- Page scripts ---

    private fun asset(name: String): String {
        val candidates = listOf("src/main/assets/browser/$name", "app/src/main/assets/browser/$name")
        return candidates.map(::File).first { it.exists() }.readText()
    }

    @Test
    fun actScriptSupportsClickByText() {
        val act = asset("pa-act.js")
        assertTrue(act.contains("opts.text"))
        assertTrue(act.contains("'TEXT_NOT_FOUND'"))
        assertTrue(act.contains("'AMBIGUOUS_TEXT'"))
        // Scroll into view before the hit test, then pointer/mouse events and click().
        assertTrue(act.indexOf("scrollIntoView") < act.indexOf("elementFromPoint"))
        assertTrue(act.contains("new PointerEvent('pointerdown'"))
    }

    @Test
    fun actScriptScrollsInstantlyRegardlessOfPageCss() {
        // 'auto' follows `scroll-behavior: smooth` (GitHub sets it), so the position read right after
        // the scroll is the old one: "did not move" and "could not be scrolled into view".
        val act = asset("pa-act.js")
        assertFalse(act.contains("behavior: 'auto'"))
        assertTrue(act.contains("scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })"))
        assertTrue(act.contains("window.scrollBy({ top: delta, behavior: 'instant' })"))
        assertTrue(act.contains("box.scrollBy({ top: delta, behavior: 'instant' })"))
    }

    @Test
    fun snapshotScriptFindsScriptDrivenClickablesWithinCaps() {
        val snap = asset("pa-snapshot.js")
        assertTrue(snap.contains("cursor === 'pointer'"))
        assertTrue(snap.contains("EXTRA_SCAN_CAP"))
        assertTrue(snap.contains("EXTRA_STYLE_CAP"))
        assertTrue(snap.contains("'clickable'"))
        assertTrue(snap.contains("MAX_ELEMENTS"))
    }

    private fun assertEquals(expected: Any?, actual: Any?, message: String) = org.junit.Assert.assertEquals(message, expected, actual)
}
