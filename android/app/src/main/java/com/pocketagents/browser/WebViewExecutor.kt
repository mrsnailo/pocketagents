package com.pocketagents.browser

import android.annotation.SuppressLint
import android.content.Context
import android.content.MutableContextWrapper
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.webkit.DownloadListener
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.channels.Channel
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.max
import kotlin.ranges.coerceIn

/**
 * WebView-backed [BrowserExecutor] that runs inside the `:browser` process.
 *
 * B2 scope: per-task WebViews (max 2 tasks), navigate, snapshot, act, wait, screenshot, close.
 * B5: Multi-profile Spaces (owner, agent-<id>, ephemeral-<taskId>).
 * Tabs: a task holds up to [BrowserTabSet.MAX_TABS_PER_TASK] pages (WebViews) sharing its
 * profile and domain scope; snapshot/act/navigate/wait/screenshot apply to the active tab.
 * Links with target=_blank / window.open open as a new tab in the same task.
 * Must be used on the main thread.
 */
class WebViewExecutor(
    private val context: Context,
    private val httpAllowedHosts: () -> Set<String> = { emptySet() },
    /** Factory for WebView creation; exposed for JVM-testable renderer-loss recovery. */
    private val webViewFactory: (Context) -> WebView = { ctx ->
        WebView(ctx).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.setSupportMultipleWindows(true)
            settings.javaScriptCanOpenWindowsAutomatically = true
            // Agent pages are never on screen. By default Chromium drops an invisible WebView's
            // renderer to background priority, and some OEMs (Xiaomi HyperOS) then starve it so badly
            // that page scripts (snapshot/act) miss their deadline on heavy sites like Reddit.
            setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        }
    },
) : BrowserExecutor {

    private val spaceManager = SpaceManager(context)

    /** Runs screenshot retention cleanup (age + count). Exposed for host process startup. */
    fun cleanupScreenshots() {
        val dir = File(context.filesDir, "browser/screenshots")
        cleanupScreenshotDir(dir)
    }

    suspend fun cleanupAll() {
        spaceManager.cleanupAll()
    }

    /** Returns all known domains from active tasks. */
    fun getKnownDomains(): Set<String> {
        val domains = mutableSetOf<String>()
        for (page in taskPages.values) {
            domains.addAll(page.domains)
        }
        return domains
    }

    /** Returns the SpaceManager for settings operations. */
    fun getSpaceManager(): SpaceManager = spaceManager

    private val main = Handler(Looper.getMainLooper())
    private val scheduler: DelayScheduler = HandlerDelayScheduler(main)
    /** Active tab of each task; every single-page action reads this. */
    private val taskPages = ConcurrentHashMap<String, TaskPage>()
    /** All tabs of each task (main thread only). [taskPages] mirrors each set's active tab. */
    private val taskTabs = ConcurrentHashMap<String, BrowserTabSet<TaskPage>>()
    /** When the agent last acted per task; script popups are only accepted right after one. */
    private val lastActAt = ConcurrentHashMap<String, Long>()
    /** Tasks whose WebView is currently re-parented into BrowserActivity (§6.1). */
    private val liveAttached = ConcurrentHashMap.newKeySet<String>()
    private val appContext: Context = context.applicationContext ?: context

    /**
     * Hand the task's live WebView to the live view. The WebView keeps its page,
     * session and cookies; its [MutableContextWrapper] base switches to [host] so
     * IME, dialogs and autofill attach to the Activity. Null when the task has no
     * page (closed, renderer lost, or the process restarted).
     */
    fun attachLive(taskId: String, host: Context): WebView? {
        val view = taskPages[taskId]?.webView ?: return null
        (view.context as? MutableContextWrapper)?.baseContext = host
        (view.parent as? android.view.ViewGroup)?.removeView(view)
        liveAttached.add(taskId)
        return view
    }

    /** Give the WebView back: detached, base context reset, laid out offscreen, alive. */
    fun detachLive(taskId: String, view: WebView) {
        liveAttached.remove(taskId)
        (view.parent as? android.view.ViewGroup)?.removeView(view)
        (view.context as? MutableContextWrapper)?.baseContext = appContext
        if (taskPages[taskId]?.webView === view) layoutOffscreen(view)
    }

    fun isLiveAttached(taskId: String): Boolean = taskId in liveAttached

    private fun layoutOffscreen(view: WebView) {
        val metrics = context.resources.displayMetrics
        val width = metrics.widthPixels.coerceAtLeast(360)
        val height = metrics.heightPixels.coerceAtLeast(640)
        view.measure(
            View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY),
        )
        view.layout(0, 0, width, height)
    }

    private fun recordStep(taskId: String, sentence: String) {
        BrowserLiveStore.update(taskId) { it.copy(lastStep = sentence) }
    }

    private fun emitPage(taskId: String, url: String, title: String?) {
        BrowserLiveStore.update(taskId) { LiveTaskReducer.applyPage(it, url, title) }
        BrowserTunnelManager.emitEvent(
            BrowserEvent(
                taskId = taskId,
                type = "page",
                url = extractOriginAndPath(url),
                title = title ?: "",
                at = System.currentTimeMillis(),
            ),
        )
    }
    private val settleScript: String by lazy {
        context.assets.open(SETTLE_ASSET).bufferedReader().use { it.readText() }
    }
    private val snapshotScript: String by lazy {
        context.assets.open(SNAPSHOT_ASSET).bufferedReader().use { it.readText() }
    }
    private val cursorScript: String by lazy {
        context.assets.open(CURSOR_ASSET).bufferedReader().use { it.readText() }
    }

    private val actScript: String by lazy {
        context.assets.open(ACT_ASSET).bufferedReader().use { it.readText() }
    }
    private val ioJob = SupervisorJob()
    private val ioScope = CoroutineScope(ioJob + Dispatchers.IO)

    /** One tab: its WebView plus the task scope it shares with the task's other tabs. */
    private class TaskPage(
        val tabId: String,
        var webView: WebView?,
        var pendingNavigation: PendingNavigation? = null,
        var domains: Set<String> = emptySet(),
        var httpHosts: Set<String> = emptySet(),
        var space: String = "owner",
        var spaceKey: String? = null,
        /** A popup's first load has not been scope-checked yet (it bypasses shouldOverrideUrlLoading). */
        var popupUnchecked: Boolean = false,
    ) {
        var pageLoaded = false
        /** A document load is in progress (between onPageStarted and onPageFinished). */
        var loading = false
        /** Bumps when a navigation commits or is blocked, so an act on a link can wait for it. */
        var navSeq = 0
        /** Bumps when a document load starts (onPageStarted), e.g. a form submit replacing the page. */
        var loadSeq = 0
    }

    private fun pageFor(taskId: String, tabId: String): TaskPage? = taskTabs[taskId]?.get(tabId)

    private fun isActiveTab(taskId: String, tabId: String): Boolean = taskTabs[taskId]?.activeId == tabId

    /** Point [taskPages] at the task's active tab (or drop it when the task has none). */
    private fun syncActive(taskId: String) {
        val active = taskTabs[taskId]?.active
        if (active == null) taskPages.remove(taskId) else taskPages[taskId] = active
    }

    private fun totalTabs(): Int = taskTabs.values.sumOf { it.size }

    /** Create a tab's WebView (offscreen, policy-hardened) wired to this task and tab. */
    private fun createTabView(taskId: String, tabId: String): WebView {
        // MutableContextWrapper lets the live view swap the base context to the
        // Activity on attach (IME, dialogs) and back to the app on detach.
        val view = webViewFactory(MutableContextWrapper(appContext)).apply {
            webViewClient = Client(taskId, tabId)
            webChromeClient = ChromeClient(taskId, tabId)
            val settings = settings
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // New windows become tabs of this task (onCreateWindow), never silently dropped.
            settings.setSupportMultipleWindows(true)
            settings.javaScriptCanOpenWindowsAutomatically = true
            setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimetype, contentLength ->
                BrowserTunnelManager.emitEvent(
                    BrowserEvent(
                        taskId = taskId,
                        type = "download_blocked",
                        url = extractOriginAndPath(url),
                        detail = "Download blocked by policy",
                        at = System.currentTimeMillis()
                    )
                )
            })
        }
        // The quiet tracker must wrap fetch/XHR before the page's own scripts capture them, or an
        // act cannot see the data a click asked for (Reddit) and snapshots too early.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(view, settleScript, setOf("*"))
        }
        layoutOffscreen(view)
        return view
    }

    private fun destroyTab(page: TaskPage, reason: String) {
        page.pendingNavigation?.let { finishNavigation(it, BrowserFrames.error(it.actionId, reason)) }
        page.pendingNavigation = null
        page.webView?.apply {
            stopLoading()
            (parent as? android.view.ViewGroup)?.removeView(this)
            destroy()
        }
        page.webView = null
        page.pageLoaded = false
    }

    /** `{activeTabId, tabs:[{tabId,url,title,active,loading}]}` for tab results. */
    private fun tabsJson(taskId: String): JSONObject {
        val set = taskTabs[taskId]
        val list = JSONArray()
        set?.entries()?.forEach { (id, page) ->
            list.put(JSONObject().apply {
                put("tabId", id)
                put("url", page.webView?.url ?: "")
                put("title", page.webView?.title ?: "")
                put("active", id == set.activeId)
                put("loading", !page.pageLoaded)
            })
        }
        return JSONObject().apply {
            put("activeTabId", set?.activeId ?: JSONObject.NULL)
            put("tabs", list)
        }
    }

    private class PendingNavigation(
        val actionId: String,
        val callback: ResultCallback,
        val timeout: Runnable,
    )

    private class ScreenshotResult(
        val path: String,
        val width: Int,
        val height: Int,
    )

    internal sealed class CleanupResult {
        object Success : CleanupResult()
        data class Failure(val errorMessage: String) : CleanupResult()
    }

    override fun execute(action: BrowserAction, callback: ResultCallback) {
        val taskId = action.taskId ?: "legacy"
        when (action.action) {
            "open" -> open(action, callback)
            "navigate" -> navigate(action, callback)
            "snapshot" -> snapshot(action, callback)
            "act" -> act(action, callback)
            "wait" -> waitAction(action, callback)
            "screenshot" -> screenshot(action, callback)
            "close" -> closeTask(action, callback)
            "tab" -> tab(action, callback)
            "eval" -> callback(BrowserFrames.error(action.actionId, "EVAL_DISABLED"))
            else -> callback(BrowserFrames.error(action.actionId, "UNSUPPORTED_ACTION"))
        }
    }

    private fun open(action: BrowserAction, callback: ResultCallback) {
        val taskId = action.taskId ?: "legacy"
        val decision = BrowserUrlPolicy.evaluate(action.url, httpAllowedHosts())
        if (decision is BrowserUrlPolicy.Decision.Blocked) {
            callback(BrowserFrames.error(action.actionId, decision.code))
            return
        }
        if (taskTabs.size >= 2 && !taskTabs.containsKey(taskId)) {
            callback(BrowserFrames.error(action.actionId, "TASK_LIMIT"))
            return
        }
        if (!taskTabs.containsKey(taskId) && totalTabs() >= BrowserTabSet.MAX_TOTAL_TABS) {
            callback(BrowserFrames.error(action.actionId, "TAB_LIMIT"))
            return
        }

        // Read space/spaceKey from action (passed from runtime via bridge)
        val space = action.options?.optString("space")?.takeIf { it.isNotBlank() } ?: "owner"
        val spaceKey = action.options?.optString("spaceKey")?.takeIf { it.isNotBlank() }

        val tabs = taskTabs.getOrPut(taskId) { BrowserTabSet() }
        val page = tabs.active ?: run {
            val tabId = tabs.peekNextId()
            val created = TaskPage(
                tabId,
                createTabView(taskId, tabId),
                // The approved task domains (sent with open) let subdomains and other approved
                // hosts load; the URL's own host is the fallback for older runtimes.
                domains = action.options?.optJSONArray("domains").toStringSet().map { it.lowercase() }.toSet()
                    .ifEmpty { action.url?.let { extractDomain(it)?.let { setOf(it) } } ?: emptySet() },
                space = space,
                spaceKey = spaceKey,
            )
            tabs.add(created)
            created
        }
        syncActive(taskId)

        // Mark ephemeral for cleanup tracking
        if (space == "ephemeral" && spaceKey != null) {
            spaceManager.markEphemeral(taskId, spaceKey)
        }
        
        // Apply space profile before loading URL (suspend)
        ioScope.launch {
            val profileApplied = spaceManager.applyProfile(page.webView!!, space, spaceKey)
            main.post {
                if (!profileApplied && space != "owner") {
                    // Never keep a WebView that would browse in the wrong session.
                    if (tabs.size == 1 && tabs.active === page) {
                        tabs.remove(page.tabId)
                        taskTabs.remove(taskId)
                        syncActive(taskId)
                        destroyTab(page, "SPACE_UNSUPPORTED")
                    }
                    callback(BrowserFrames.error(action.actionId, "SPACE_UNSUPPORTED"))
                } else {
                    page.pendingNavigation?.let { finishNavigation(it, BrowserFrames.error(it.actionId, "SUPERSEDED")) }
                    val timeout = Runnable {
                        page.webView?.stopLoading()
                        finishNavigation(page, BrowserFrames.error(action.actionId, "TIMEOUT", status = "timeout"))
                    }
                    page.pendingNavigation = PendingNavigation(action.actionId, callback, timeout)
                    main.postDelayed(timeout, action.timeoutMs)
                    page.pageLoaded = false
                    page.webView?.loadUrl(action.url!!)
                }
            }
        }
    }

    /**
     * Tab operations for one task (`options.op`): `new` (optional url; same profile and
     * domain scope), `switch`/`close` (`options.tabId`) and `list`. Results carry the tab list.
     */
    private fun tab(action: BrowserAction, callback: ResultCallback) {
        val taskId = action.taskId ?: "legacy"
        val tabs = taskTabs[taskId]
        val current = tabs?.active
        if (tabs == null || current == null) {
            callback(BrowserFrames.error(action.actionId, "NO_PAGE"))
            return
        }
        val op = action.options?.optString("op").orEmpty()
        val tabId = action.options?.optString("tabId")?.takeIf { it.isNotBlank() }
        when (op) {
            "list" -> callback(tabResult(action.actionId, taskId, "list"))
            "switch" -> {
                if (tabId == null || !tabs.switchTo(tabId)) {
                    callback(BrowserFrames.error(action.actionId, "TAB_NOT_FOUND"))
                    return
                }
                syncActive(taskId)
                tabs.active?.webView?.let { emitPage(taskId, it.url ?: "", it.title) }
                recordStep(taskId, "Switched to tab $tabId")
                callback(tabResult(action.actionId, taskId, "switch"))
            }
            "close" -> {
                val target = tabId ?: tabs.activeId
                val removing = target?.let { tabs[it] }
                if (target == null || removing == null) {
                    callback(BrowserFrames.error(action.actionId, "TAB_NOT_FOUND"))
                    return
                }
                if (tabs.size <= 1) {
                    // The last tab is the task's page; closing it is browser_close.
                    callback(BrowserFrames.error(action.actionId, "LAST_TAB"))
                    return
                }
                if (isLiveAttached(taskId) && removing === taskPages[taskId]) {
                    // The owner is watching this tab in the live view; never pull it out from under them.
                    callback(BrowserFrames.error(action.actionId, "TAB_IN_LIVE_VIEW"))
                    return
                }
                tabs.remove(target)
                syncActive(taskId)
                destroyTab(removing, "TAB_CLOSED")
                tabs.active?.webView?.let { emitPage(taskId, it.url ?: "", it.title) }
                recordStep(taskId, "Closed tab $target")
                callback(tabResult(action.actionId, taskId, "close"))
            }
            "new" -> newTab(action, taskId, tabs, current, callback)
            else -> callback(BrowserFrames.error(action.actionId, "INVALID_ARGUMENTS"))
        }
    }

    private fun tabResult(actionId: String, taskId: String, op: String, extra: JSONObject? = null): BrowserResult {
        val json = tabsJson(taskId).put("op", op)
        extra?.keys()?.forEach { key -> json.put(key, extra.get(key)) }
        val tabs = json.getJSONArray("tabs")
        val lines = (0 until tabs.length()).map { i ->
            val t = tabs.getJSONObject(i)
            tabLine(t.optString("tabId"), t.optString("title"), t.optString("url"), t.optBoolean("active"))
        }
        return BrowserResult(actionId, ok = true, resultText = lines.joinToString("\n"), resultJson = json, status = "ok")
    }

    private fun newTab(action: BrowserAction, taskId: String, tabs: BrowserTabSet<TaskPage>, current: TaskPage, callback: ResultCallback) {
        if (tabs.isFull || totalTabs() >= BrowserTabSet.MAX_TOTAL_TABS) {
            callback(BrowserFrames.error(action.actionId, "TAB_LIMIT"))
            return
        }
        val url = action.url?.takeIf { it.isNotBlank() }
        if (url != null) {
            val decision = BrowserUrlPolicy.evaluate(url, httpAllowedHosts())
            if (decision is BrowserUrlPolicy.Decision.Blocked) {
                callback(BrowserFrames.error(action.actionId, decision.code))
                return
            }
            val host = extractDomain(url)
            if (host != null && !hostInScope(host, current.domains)) {
                callback(BrowserFrames.error(action.actionId, "OUT_OF_SCOPE"))
                return
            }
        }
        val tabId = tabs.peekNextId()
        val page = TaskPage(
            tabId,
            createTabView(taskId, tabId),
            domains = current.domains,
            httpHosts = current.httpHosts,
            space = current.space,
            spaceKey = current.spaceKey,
        )
        tabs.add(page)
        syncActive(taskId)
        ioScope.launch {
            // Same Space as the task: the new tab shares its session (or its incognito profile).
            val view = page.webView
            val profileApplied = view != null && spaceManager.applyProfile(view, page.space, page.spaceKey)
            main.post {
                if (pageFor(taskId, tabId) !== page) {
                    callback(BrowserFrames.error(action.actionId, "TAB_CLOSED"))
                    return@post
                }
                if (!profileApplied && page.space != "owner") {
                    tabs.remove(tabId)
                    syncActive(taskId)
                    destroyTab(page, "SPACE_UNSUPPORTED")
                    callback(BrowserFrames.error(action.actionId, "SPACE_UNSUPPORTED"))
                    return@post
                }
                recordStep(taskId, if (url != null) "Opened a new tab: ${pathLabel(url)}" else "Opened a new tab")
                if (url == null) {
                    page.webView?.loadUrl("about:blank")
                    callback(tabResult(action.actionId, taskId, "new", JSONObject().put("tabId", tabId)))
                    return@post
                }
                val timeout = Runnable {
                    page.webView?.stopLoading()
                    finishNavigation(page, BrowserFrames.error(action.actionId, "TIMEOUT", status = "timeout"))
                }
                page.pendingNavigation = PendingNavigation(action.actionId, { loaded ->
                    callback(if (loaded.ok) tabResult(action.actionId, taskId, "new", JSONObject().put("tabId", tabId)) else loaded)
                }, timeout)
                main.postDelayed(timeout, action.timeoutMs)
                page.pageLoaded = false
                page.webView?.loadUrl(url)
            }
        }
    }

    private fun navigate(action: BrowserAction, callback: ResultCallback) {
        val taskId = action.taskId ?: "legacy"
        val page = taskPages[taskId]
        if (page == null) {
            callback(BrowserFrames.error(action.actionId, "NO_PAGE"))
            return
        }
        if (action.url == "about:back") {
            if (page.webView?.canGoBack() == true) {
                page.webView?.goBack()
                callback(BrowserResult(
                    action.actionId,
                    ok = true,
                    resultText = "Navigated back",
                    resultJson = JSONObject().put("url", "about:back").put("title", page.webView?.title ?: ""),
                    status = "ok"
                ))
            } else {
                callback(BrowserFrames.error(action.actionId, "NO_PAGE"))
            }
            return
        }
        val decision = BrowserUrlPolicy.evaluate(action.url, httpAllowedHosts())
        if (decision is BrowserUrlPolicy.Decision.Blocked) {
            callback(BrowserFrames.error(action.actionId, decision.code))
            return
        }
        val domain = extractDomain(action.url!!)
        if (domain != null && !hostInScope(domain, page.domains)) {
            callback(BrowserFrames.error(action.actionId, "OUT_OF_SCOPE"))
            return
        }
        page.pendingNavigation?.let { finishNavigation(it, BrowserFrames.error(it.actionId, "SUPERSEDED")) }
        val timeout = Runnable {
            page.webView?.stopLoading()
            finishNavigation(page, BrowserFrames.error(action.actionId, "TIMEOUT", status = "timeout"))
        }
        page.pendingNavigation = PendingNavigation(action.actionId, callback, timeout)
        main.postDelayed(timeout, action.timeoutMs)
        page.pageLoaded = false
        recordStep(taskId, "Went to ${pathLabel(action.url!!)}")
        page.webView?.loadUrl(action.url!!)
    }

    private fun snapshot(action: BrowserAction, callback: ResultCallback) {
        val taskId = action.taskId ?: "legacy"
        val page = taskPages[taskId]
        if (page == null || !page.pageLoaded) {
            callback(BrowserFrames.error(action.actionId, "NO_PAGE"))
            return
        }
        val opts = JSONObject().apply {
            action.selector?.let { put("selector", it) }
            val maxChars = action.options?.let { o ->
                if (o.has("maxChars") && !o.isNull("maxChars")) {
                    try { o.getInt("maxChars") } catch (_: Exception) { o.optInt("maxChars") }
                } else {
                    null
                }
            } ?: action.value?.let { resolveMaxChars(it) } ?: 12000
            put("maxChars", maxChars.coerceIn(1000, 24000))
            val mode = action.options?.optString("mode")
                ?: action.value?.let { resolveMode(it) }
            mode?.let { put("mode", it) }
        }
        val view = page.webView
        if (view == null) {
            callback(BrowserFrames.error(action.actionId, "NO_PAGE"))
            return
        }
        // A lost or never-sent answer used to hold this action (and the queue behind it) until the
        // IPC deadline; ask again, then report the page as unresponsive within the action's budget.
        askWithRetry(
            scheduler, snapshotAttemptMs(action.timeoutMs), SNAPSHOT_ACTION_ATTEMPTS,
            ask = { reply -> view.evaluateJavascript("$snapshotScript($opts)") { reply(it) } },
            onAnswer = { raw -> callback(withTabInfo(taskId, parseSnapshot(action.actionId, raw))) },
            onGiveUp = { callback(BrowserFrames.error(action.actionId, "PAGE_UNRESPONSIVE")) },
        )
    }

    /** Stamp the active tab id and tab count on a page result so the agent always knows where it is. */
    private fun withTabInfo(taskId: String, result: BrowserResult): BrowserResult {
        val json = result.resultJson as? JSONObject ?: return result
        val tabs = taskTabs[taskId] ?: return result
        json.put("tabId", tabs.activeId ?: JSONObject.NULL)
        json.put("tabCount", tabs.size)
        return result
    }

    private fun act(action: BrowserAction, callback: ResultCallback) {
        val taskId = action.taskId ?: "legacy"
        val page = taskPages[taskId]
        if (page == null || !page.pageLoaded) {
            callback(BrowserFrames.error(action.actionId, "NO_PAGE"))
            return
        }
        val ref = action.ref
        // Click-by-text fallback: no ref, the page script finds the element by its visible text.
        val text = action.options?.optString("text")?.takeIf { it.isNotBlank() }
        val kind = action.kind ?: ""
        // Scrolling without a target scrolls the page.
        if (ref == null && text == null && kind != "scroll") {
            callback(BrowserFrames.error(action.actionId, "INVALID_ARGUMENTS"))
            return
        }
        val value = action.value ?: ""
        val allowCommit = action.options?.optBoolean("allowCommit") == true
        val knownRef = action.snapshotId != null
        val opts = JSONObject().apply {
            ref?.let { put("ref", it) }
            text?.let { put("text", it) }
            put("kind", kind)
            put("value", value)
            put("allowCommit", allowCommit)
            put("knownRef", knownRef)
        }
        val webView = page.webView
        if (webView == null) {
            callback(BrowserFrames.error(action.actionId, "NO_PAGE"))
            return
        }
        // Every step below asks the page something, and the page may never answer (a document swap
        // drops answers; a busy or stuck renderer answers late or not at all). The guard answers the
        // act exactly once, inside its deadline, saying how far it got.
        val guard = ActGuard(scheduler, actDeadlineMs(action.timeoutMs), action.actionId, callback)
        // Owner watching: show the agent cursor gliding to the target first, then act as it lands.
        if (isLiveAttached(taskId)) {
            val cursorOpts = JSONObject().apply {
                ref?.let { put("ref", it) }
                text?.let { put("text", it) }
                put("kind", kind)
                put("verb", cursorVerb(kind, value))
            }
            askWithRetry(
                scheduler, EVAL_WATCHDOG_MS, EVAL_ATTEMPTS,
                ask = { reply -> webView.evaluateJavascript("$cursorScript($cursorOpts)") { reply(it) } },
                onAnswer = { nameRaw ->
                    recordStep(taskId, stepSentence(kind, value, decodeJsString(nameRaw) ?: text?.take(40)))
                    main.postDelayed({ runAct(taskId, page, action, opts, guard) }, CURSOR_GLIDE_MS)
                },
                onGiveUp = { guard.unresponsive() },
            )
            return
        }
        if (ref == null) {
            recordStep(taskId, stepSentence(kind, value, text?.take(40)))
            runAct(taskId, page, action, opts, guard)
            return
        }
        val markScript = markElementScript(ref, outline = false)
        askWithRetry(
            scheduler, EVAL_WATCHDOG_MS, EVAL_ATTEMPTS,
            ask = { reply -> webView.evaluateJavascript(markScript) { reply(it) } },
            onAnswer = { nameRaw ->
                recordStep(taskId, stepSentence(kind, value, decodeJsString(nameRaw)))
                runAct(taskId, page, action, opts, guard)
            },
            onGiveUp = { guard.unresponsive() },
        )
    }

    private fun runAct(
        taskId: String,
        page: TaskPage,
        action: BrowserAction,
        opts: JSONObject,
        guard: ActGuard,
        attempt: Int = 1,
    ) {
        // Already answered (deadline passed, page unresponsive): never act after the agent was told.
        if (guard.done) return
        val view = page.webView
        if (view == null) {
            guard.answer(BrowserFrames.error(action.actionId, "NO_PAGE"))
            return
        }
        val openedBefore = taskTabs[taskId]?.openedCount ?: 0
        val navSeqBefore = page.navSeq
        val loadSeqBefore = page.loadSeq
        lastActAt[taskId] = System.currentTimeMillis()
        var answered = false

        fun afterAct(actResult: BrowserResult) {
            if (guard.done) return
            guard.stage = ActStage.RAN
            val actJson = actResult.resultJson as? JSONObject
            // A link click's page load starts and commits a while later; until then the old page looks
            // quiet, so wait for the commit (or block) before snapshotting.
            val followsLink = actJson?.optBoolean("navigates") == true
            val timeoutMs = action.options?.optInt("timeoutMs")?.takeIf { it > 0 }
                ?: if (followsLink) ACT_NAVIGATION_TIMEOUT_MS else 3000
            settleAndSnapshot(
                page, action.actionId, timeoutMs,
                minWaitMs = ACT_NAVIGATION_GRACE_MS,
                navSeqBase = navSeqBefore,
                requireNavigation = followsLink,
                requestsSince = actJson?.optDouble("mark")?.takeIf { !it.isNaN() },
            ) { settled ->
                if (guard.done) return@settleAndSnapshot
                if (!settled.ok) {
                    // The act ran; a failed settle must not read as "the act failed" (the agent repeats it).
                    guard.unresponsive()
                    return@settleAndSnapshot
                }
                // The act opened a new tab (target=_blank / window.open): report that tab's page.
                val tabs = taskTabs[taskId]
                val opened = tabs != null && tabs.openedCount > openedBefore && tabs.active !== page
                val target = if (opened) tabs!!.active!! else page
                val snapOpts = JSONObject().apply {
                    put("maxChars", 12000)
                    put("mode", "interactive")
                }
                val snapshotTarget = {
                    val targetView = target.webView
                    if (targetView == null) {
                        guard.unresponsive()
                    } else {
                        // Same lost-answer risk as the settle poll: ask again, then give up instead of hanging.
                        askWithRetry(
                            scheduler, SNAPSHOT_WATCHDOG_MS, SNAPSHOT_ATTEMPTS,
                            ask = { reply -> targetView.evaluateJavascript("$snapshotScript($snapOpts)") { reply(it) } },
                            onAnswer = { snapRaw ->
                                val snapResult = withTabInfo(taskId, parseSnapshot(action.actionId, snapRaw))
                                val resultJson = JSONObject().apply {
                                    put("act", actResult.resultJson)
                                    put("after", snapResult.resultJson)
                                    if (opened) put("newTab", target.tabId)
                                }
                                guard.answer(BrowserResult(
                                    actionId = action.actionId,
                                    ok = true,
                                    resultText = actResult.resultText,
                                    resultJson = resultJson,
                                    status = "ok",
                                ))
                            },
                            onGiveUp = { guard.unresponsive() },
                        )
                    }
                }
                if (opened) settleAndSnapshot(target, action.actionId, NEW_TAB_SETTLE_MS) { snapshotTarget() } else snapshotTarget()
            }
        }

        // The act script changes the page, so it is never re-sent. Its answer can be lost when the act
        // itself replaces the document (a form submit): a load that started since is proof it ran.
        fun checkActAnswer(check: Int) {
            scheduler.schedule(ACT_SCRIPT_WATCHDOG_MS) {
                if (answered || guard.done) return@schedule
                if (page.navSeq != navSeqBefore || page.loadSeq != loadSeqBefore) {
                    answered = true
                    afterAct(lostAnswerActResult(action.actionId, opts))
                } else if (check < ACT_SCRIPT_CHECKS) {
                    checkActAnswer(check + 1)
                } else {
                    guard.unresponsive()
                }
            }
        }

        guard.stage = ActStage.SENT
        checkActAnswer(1)
        view.evaluateJavascript("$actScript($opts)") { raw ->
            if (answered || guard.done) return@evaluateJavascript
            answered = true
            val actResult = parseActResult(action.actionId, raw)
            if (!actResult.ok) {
                // The page refused: nothing ran.
                guard.stage = ActStage.NOT_STARTED
                // Like Playwright's actionability retries: an element covered by an animating dialog
                // or a page still rendering often becomes clickable a moment later.
                if (actResult.error == "NOT_INTERACTABLE" && attempt < ACT_RETRY_ATTEMPTS) {
                    main.postDelayed({ runAct(taskId, page, action, opts, guard, attempt + 1) }, ACT_RETRY_DELAY_MS)
                } else {
                    guard.answer(actResult)
                }
                return@evaluateJavascript
            }
            afterAct(actResult)
        }
    }

    private fun waitAction(action: BrowserAction, callback: ResultCallback) {
        val taskId = action.taskId ?: "legacy"
        val page = taskPages[taskId]
        if (page == null) {
            callback(BrowserFrames.error(action.actionId, "NO_PAGE"))
            return
        }
        val waitFor = action.options?.optString("waitFor") ?: "settle"
        val waitValue = action.options?.optString("waitValue") ?: ""
        // optInt answers 0 for a missing key: that made every browser_wait return "Settle timeout" at once.
        val timeoutMs = waitTimeoutMs(action.options, action.timeoutMs)
        when (waitFor) {
            "load" -> {
                if (page.pendingNavigation != null) {
                    val pending = page.pendingNavigation!!
                    val originalCallback = pending.callback
                    val newTimeout = Runnable {
                        page.webView?.stopLoading()
                        finishNavigation(page, BrowserFrames.error(pending.actionId, "TIMEOUT", status = "timeout"))
                    }
                    main.removeCallbacks(pending.timeout)
                    page.pendingNavigation = PendingNavigation(pending.actionId, originalCallback, newTimeout)
                    main.postDelayed(newTimeout, timeoutMs.toLong())
                    callback(BrowserResult(action.actionId, ok = true, resultText = "Waiting for load", status = "ok"))
                } else {
                    callback(BrowserResult(action.actionId, ok = true, resultText = "Already loaded", status = "ok"))
                }
            }
            "settle" -> {
                // Requests older than the settle tracker's stuck limit (long polls) do not hold the page busy.
                settleAndSnapshot(page, action.actionId, timeoutMs, requestsSince = 0.0) { result ->
                    callback(result)
                }
            }
            "text" -> {
                pollForText(page, action.actionId, waitValue, timeoutMs) { result ->
                    callback(result)
                }
            }
            "ref" -> {
                pollForRef(page, action.actionId, waitValue, timeoutMs) { result ->
                    callback(result)
                }
            }
            else -> callback(BrowserFrames.error(action.actionId, "INVALID_ARGUMENTS"))
        }
    }

    private fun screenshot(action: BrowserAction, callback: ResultCallback) {
        val taskId = action.taskId ?: "legacy"
        val page = taskPages[taskId]
        if (page == null || !page.pageLoaded) {
            callback(BrowserFrames.error(action.actionId, "NO_PAGE"))
            return
        }
        val maxWidth = action.options?.optInt("maxWidth") ?: 720
        val currentActionId = action.actionId
        ioScope.launch {
            val result = withContext(Dispatchers.Main) {
                captureScreenshot(page.webView!!, currentActionId, maxWidth)
            }
            val finalResult = cleanupAndReturn(result, currentActionId)
            main.post { callback(finalResult) }
        }
    }

    private fun closeTask(action: BrowserAction, callback: ResultCallback) {
        val taskId = action.taskId ?: "legacy"
        val page = taskPages.remove(taskId)
        val allTabs = taskTabs.remove(taskId)?.clear().orEmpty().ifEmpty { listOfNotNull(page) }
        lastActAt.remove(taskId)
        liveAttached.remove(taskId)
        BrowserLiveStore.update(taskId) { it.copy(mode = "CLOSED", lastStep = "Closed the browser") }
        // Every tab's WebView goes first: an incognito profile cannot be deleted while in use.
        allTabs.forEach { destroyTab(it, "BROWSER_CLOSED") }
        val ephemeral = allTabs.firstOrNull { it.space == "ephemeral" }
        if (ephemeral != null) {
            // Incognito: delete the throwaway profile (cookies, storage, cache) now the task is gone.
            ioScope.launch { spaceManager.deleteEphemeralProfile(taskId, ephemeral.spaceKey) }
        }
        callback(BrowserResult(action.actionId, ok = true, resultText = "Task closed", status = "ok"))
    }

    private fun settleAndSnapshot(
        page: TaskPage,
        actionId: String,
        timeoutMs: Int,
        minWaitMs: Long = 0,
        /** navSeq before the act: a navigation after it (even in-page) must show new content first. */
        navSeqBase: Int? = null,
        /** The act followed a link: wait for that navigation to commit or be blocked. */
        requireNavigation: Boolean = false,
        /** Wait only for requests started after this page-clock mark (the act), not long polls. */
        requestsSince: Double? = null,
        callback: (BrowserResult) -> Unit,
    ) {
        val startTime = System.currentTimeMillis()
        var finished = false
        fun finish(result: BrowserResult) {
            if (finished) return
            finished = true
            callback(result)
        }
        // Polls are numbered so a late answer from a superseded poll is ignored.
        var pollSeq = 0

        fun poll() {
            if (finished) return
            if (System.currentTimeMillis() - startTime >= timeoutMs.toLong()) {
                finish(BrowserResult(actionId, ok = true, resultText = "Settle timeout", resultJson = JSONObject().put("settled", false), status = "ok"))
                return
            }
            val view = page.webView
            if (view == null) {
                finish(BrowserFrames.error(actionId, "NO_PAGE"))
                return
            }
            val seq = ++pollSeq
            // A question asked while the new document replaces the old one may never be answered;
            // without this watchdog the poll chain stopped and the act hung until its 30 s deadline.
            main.postDelayed({ if (seq == pollSeq) poll() }, SETTLE_POLL_WATCHDOG_MS)
            val pendingExpr = if (requestsSince != null) "s.pending($requestsSince)" else "s.inflight"
            view.evaluateJavascript("(function(){var s=window.__paSettle;return {readyState:document.readyState,quietMs:s?s.quietMs:0,inflight:s?$pendingExpr:0,mutatedSinceNav:s?s.mutatedSinceNav:true};})()") { raw ->
                val result = try {
                    val inner = JSONObject("{\"v\":$raw}").optString("v", "")
                    JSONObject(inner)
                } catch (_: Exception) {
                    if (seq == pollSeq) {
                        pollSeq++
                        main.postDelayed({ poll() }, 100L)
                    }
                    return@evaluateJavascript
                }
                if (seq != pollSeq) return@evaluateJavascript
                pollSeq++
                val readyState = result.optString("readyState", "loading")
                val quietMs = result.optLong("quietMs", 0)
                val inflight = result.optInt("inflight", 0)
                val navigated = navSeqBase != null && page.navSeq > navSeqBase
                // In-page (pushState) navigations change the URL before the new content renders.
                val contentReady = !navigated || result.optBoolean("mutatedSinceNav", true)
                val waited = System.currentTimeMillis() - startTime >= minWaitMs &&
                    (!requireNavigation || navigated) && contentReady
                if (waited && !page.loading && readyState == "complete" && quietMs >= 500 && inflight == 0) {
                    finish(BrowserResult(actionId, ok = true, resultText = "Settled", resultJson = JSONObject().put("settled", true), status = "ok"))
                } else {
                    main.postDelayed({ poll() }, 100L)
                }
            }
        }

        if (page.pendingNavigation != null) {
            val pending = page.pendingNavigation!!
            val originalCallback = pending.callback
            val newTimeout = Runnable {
                page.webView?.stopLoading()
                finishNavigation(page, BrowserFrames.error(pending.actionId, "TIMEOUT", status = "timeout"))
            }
            main.removeCallbacks(pending.timeout)
            page.pendingNavigation = PendingNavigation(pending.actionId, { result ->
                if (result.ok) {
                    poll()
                } else {
                    finish(result)
                }
            }, newTimeout)
            main.postDelayed(newTimeout, timeoutMs.toLong())
        } else {
            poll()
        }
    }

    private fun pollForText(page: TaskPage, actionId: String, text: String, timeoutMs: Int, callback: (BrowserResult) -> Unit) {
        val opts = JSONObject().apply {
            put("maxChars", 24000)
            put("mode", "text")
        }
        pollPage(page, actionId, timeoutMs, "$snapshotScript($opts)", callback) { raw ->
            val snapResult = parseSnapshot(actionId, raw)
            val snapText = snapResult.resultText ?: ""
            if (snapResult.ok && text.isNotBlank() && snapText.contains(text, ignoreCase = true)) {
                BrowserResult(actionId, ok = true, resultText = "Text found: $text", status = "ok")
            } else {
                null
            }
        }
    }

    private fun pollForRef(page: TaskPage, actionId: String, ref: String, timeoutMs: Int, callback: (BrowserResult) -> Unit) {
        val safeRef = JSONObject.quote(ref)
        val script = "(function(){var el=document.querySelector('[data-pa-ref=\"'+$safeRef+'\"]');return el?{visible:el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})}:null;})()"
        pollPage(page, actionId, timeoutMs, script, callback) { raw ->
            val result = try {
                JSONObject("{\"v\":$raw}").optString("v", "")
            } catch (_: Exception) {
                ""
            }
            val json = if (result != "null" && result != "") (try { JSONObject(result) } catch (_: Exception) { null }) else null
            if (json?.optBoolean("visible") == true) BrowserResult(actionId, ok = true, resultText = "Element $ref visible", status = "ok") else null
        }
    }

    /**
     * Re-ask [script] every 250 ms until [match] returns a result or [timeoutMs] passes. A question
     * the page never answers is re-asked after [EVAL_WATCHDOG_MS] instead of ending the poll chain
     * (which left the wait hanging until the IPC deadline).
     */
    private fun pollPage(
        page: TaskPage,
        actionId: String,
        timeoutMs: Int,
        script: String,
        callback: (BrowserResult) -> Unit,
        match: (String?) -> BrowserResult?,
    ) {
        val startTime = System.currentTimeMillis()
        var finished = false
        var pollSeq = 0
        fun finish(result: BrowserResult) {
            if (finished) return
            finished = true
            callback(result)
        }
        fun poll() {
            if (finished) return
            if (System.currentTimeMillis() - startTime >= timeoutMs.toLong()) {
                finish(BrowserFrames.error(actionId, "TIMEOUT", status = "timeout"))
                return
            }
            val view = page.webView
            if (view == null) {
                finish(BrowserFrames.error(actionId, "NO_PAGE"))
                return
            }
            val seq = ++pollSeq
            scheduler.schedule(EVAL_WATCHDOG_MS) { if (seq == pollSeq) poll() }
            view.evaluateJavascript(script) { raw ->
                if (finished) return@evaluateJavascript
                match(raw)?.let { finish(it); return@evaluateJavascript }
                // A late answer from a superseded ask only counts as a match; the newer ask continues.
                if (seq != pollSeq) return@evaluateJavascript
                pollSeq++
                main.postDelayed({ poll() }, 250L)
            }
        }
        poll()
    }

    private fun parseActResult(actionId: String, raw: String?): BrowserResult {
        val json = try {
            val inner = JSONObject("{\"v\":$raw}").optString("v", "")
            JSONObject(inner)
        } catch (_: Exception) {
            return BrowserFrames.error(actionId, "SNAPSHOT_FAILED")
        }
        if (!json.optBoolean("ok", false)) {
            // Keep the resolved ref/name and any text-match candidates for the runtime.
            return BrowserResult(actionId, ok = false, resultJson = json, error = json.optString("error", "UNKNOWN"), status = "error")
        }
        return BrowserResult(actionId, ok = true, resultText = json.optString("message", ""), resultJson = json, status = "ok")
    }

    private fun parseSnapshot(actionId: String, raw: String?): BrowserResult {
        val json = try {
            val inner = JSONObject("{\"v\":$raw}").optString("v", "")
            JSONObject(inner)
        } catch (_: Exception) {
            return BrowserFrames.error(actionId, "SNAPSHOT_FAILED")
        }
        if (!json.optBoolean("ok", false)) {
            return BrowserFrames.error(actionId, json.optString("error", "SNAPSHOT_FAILED"))
        }
        val text = json.optString("text", "")
        json.remove("text")
        json.remove("ok")
        return BrowserResult(actionId, ok = true, resultText = text, resultJson = json, status = "ok")
    }

    private fun captureScreenshot(view: WebView, actionId: String, maxWidth: Int): ScreenshotResult {
        var bitmap: Bitmap? = null
        try {
            val scale = (maxWidth.toFloat() / view.width).coerceAtMost(1f)
            bitmap = Bitmap.createBitmap(
                (view.width * scale).toInt().coerceAtLeast(1),
                (view.height * scale).toInt().coerceAtLeast(1),
                Bitmap.Config.ARGB_8888,
            )
            Canvas(bitmap).apply { scale(scale, scale) }.also(view::draw)
            val dir = File(context.filesDir, "browser/screenshots").apply { mkdirs() }
            cleanupScreenshotDirReserve(dir, 1)
            val file = File(dir, "${actionIdForFile(actionId)}.jpg")
            file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.JPEG, 80, it) }
            return ScreenshotResult(file.absolutePath, bitmap.width, bitmap.height)
        } catch (e: Exception) {
            return ScreenshotResult("", 0, 0)
        } finally {
            bitmap?.recycle()
        }
    }

    private suspend fun cleanupAndReturn(result: ScreenshotResult, actionId: String): BrowserResult {
        val cleanupResult = withContext(Dispatchers.IO) {
            val dir = File(context.filesDir, "browser/screenshots")
            cleanupScreenshotDir(dir, reserve = 1)
        }
        return when {
            result.path.isNotBlank() -> BrowserResult(
                actionId = actionId,
                ok = true,
                resultJson = JSONObject().apply {
                    put("path", result.path)
                    put("width", result.width)
                    put("height", result.height)
                },
                status = "ok",
            )
            else -> BrowserFrames.error(actionId, (cleanupResult as? CleanupResult.Failure)?.errorMessage ?: "SCREENSHOT_FAILED")
        }
    }

    private fun finishNavigation(page: TaskPage, result: BrowserResult) {
        val pending = page.pendingNavigation ?: return
        page.pendingNavigation = null
        main.removeCallbacks(pending.timeout)
        pending.callback(result)
    }

    private fun finishNavigation(pending: PendingNavigation, result: BrowserResult) {
        main.removeCallbacks(pending.timeout)
        pending.callback(result)
    }

    private fun cleanupScreenshotDirReserve(dir: File, reserve: Int) {
        val files = dir.listFiles()?.filter { it.isFile }?.filter { file ->
            val ext = file.extension?.lowercase() ?: ""
            ext in SCREENSHOT_EXTENSIONS
        } ?: return
        val now = System.currentTimeMillis()
        val dayMs = 24 * 60 * 60 * 1000L
        files.filter { now - it.lastModified() > dayMs }.forEach { it.delete() }
        val remaining = files.filter { it.exists() }.sortedBy { it.lastModified() }
        val maxAllowed = (MAX_SCREENSHOTS - reserve).coerceAtLeast(0)
        if (remaining.size > maxAllowed) {
            remaining.take(remaining.size - maxAllowed).forEach { it.delete() }
        }
    }

    internal fun cleanupScreenshotDir(dir: File, reserve: Int = 0): CleanupResult {
        if (!dir.exists()) return CleanupResult.Success
        val files = dir.listFiles()?.filter { it.isFile }?.filter { file ->
            val ext = file.extension?.lowercase() ?: ""
            ext in SCREENSHOT_EXTENSIONS
        }?.sortedBy { it.lastModified() } ?: return CleanupResult.Success

        val reserveClamped = reserve.coerceAtLeast(0).coerceAtMost(MAX_SCREENSHOTS)
        val maxAllowed = (MAX_SCREENSHOTS - reserveClamped).coerceAtLeast(0)
        val toDelete = files.take(max(0, files.size - maxAllowed))

        var hadError = false
        for (file in toDelete) {
            if (!file.delete()) hadError = true
        }
        return if (hadError) CleanupResult.Failure("PARTIAL_DELETE") else CleanupResult.Success
    }

    private inner class Client(private val taskId: String, private val tabId: String) : WebViewClient() {
        private fun blockedEvent(url: String, detail: String) {
            pageFor(taskId, tabId)?.let { it.navSeq++ }
            BrowserTunnelManager.emitEvent(
                BrowserEvent(
                    taskId = taskId,
                    type = "navigation_blocked",
                    url = extractOriginAndPath(url),
                    detail = detail,
                    at = System.currentTimeMillis()
                )
            )
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            val decision = BrowserUrlPolicy.evaluate(url, httpAllowedHosts())
            if (decision is BrowserUrlPolicy.Decision.Blocked) {
                blockedEvent(url, "Navigation blocked by policy")
                return true
            }
            val host = extractDomain(url)
            if (host != null) {
                val page = pageFor(taskId, tabId)
                if (page != null && !hostInScope(host, page.domains)) {
                    blockedEvent(url, "Out of scope domain")
                    return true
                }
            }
            pageFor(taskId, tabId)?.popupUnchecked = false
            return false
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            // A popup's first navigation may not pass shouldOverrideUrlLoading: check it here
            // and drop the tab when it points outside policy or the task's domains.
            val page = pageFor(taskId, tabId) ?: return
            page.loading = true
            page.loadSeq++
            if (!page.popupUnchecked) return
            page.popupUnchecked = false
            if (url == "about:blank") return
            val blockedByPolicy = BrowserUrlPolicy.evaluate(url, httpAllowedHosts()) is BrowserUrlPolicy.Decision.Blocked
            val host = extractDomain(url)
            if (blockedByPolicy || (host != null && !hostInScope(host, page.domains))) {
                view.stopLoading()
                blockedEvent(url, if (blockedByPolicy) "New tab blocked by policy" else "New tab out of scope domain")
                main.post { closePopupTab(taskId, tabId) }
            }
        }

        override fun onPageFinished(view: WebView, url: String) {
            val page = pageFor(taskId, tabId)
            if (page != null) {
                page.pageLoaded = true
                page.loading = false
                // Install the settle tracker (idempotent) so act/wait can detect a quiet page.
                view.evaluateJavascript(settleScript, null)
                if (isActiveTab(taskId, tabId)) {
                    val originAndPath = extractOriginAndPath(url)
                    BrowserTunnelManager.emitEvent(
                        BrowserEvent(
                            taskId = taskId,
                            type = "navigated",
                            url = originAndPath,
                            at = System.currentTimeMillis()
                        )
                    )
                    emitPage(taskId, url, view.title)
                }
            }
            page?.pendingNavigation?.let { finishNavigation(page, BrowserResult(
                it.actionId,
                ok = true,
                resultText = view.title ?: "",
                resultJson = JSONObject().put("url", url).put("title", view.title ?: ""),
                status = "ok",
            )) }
        }

        /** Same-document (SPA) navigations do not fire onPageFinished. */
        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            pageFor(taskId, tabId)?.let { it.navSeq++ }
            if (!isReload && pageFor(taskId, tabId)?.pageLoaded == true && isActiveTab(taskId, tabId)) emitPage(taskId, url, view.title)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            val page = pageFor(taskId, tabId)
            page?.pendingNavigation?.let { pending ->
                finishNavigation(page, BrowserFrames.error(pending.actionId, "LOAD_FAILED: ${error.description}"))
            }
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            val page = pageFor(taskId, tabId)
            page?.pendingNavigation?.let { pending ->
                finishNavigation(page, BrowserFrames.error(pending.actionId, "RENDERER_GONE"))
            }
            if (page?.webView === view) {
                page.webView = null
                page.pageLoaded = false
            }
            view.destroy()
            BrowserTunnelManager.emitEvent(
                BrowserEvent(
                    taskId = taskId,
                    type = "renderer_gone",
                    detail = "Renderer process crashed",
                    at = System.currentTimeMillis()
                )
            )
            return true
        }
    }

    /** Drop a popup tab that was refused after it opened (scope/policy). */
    private fun closePopupTab(taskId: String, tabId: String) {
        val tabs = taskTabs[taskId] ?: return
        val page = tabs[tabId] ?: return
        if (isLiveAttached(taskId) && page === taskPages[taskId]) return
        tabs.remove(tabId)
        syncActive(taskId)
        destroyTab(page, "OUT_OF_SCOPE")
    }

    /**
     * target=_blank / window.open from a page: becomes a new tab of the same task
     * (same profile and domain scope) and the active tab, like a browser would.
     * Refused when the tab cap is reached, or when a script opens a window that no
     * agent click or owner gesture asked for (pop-up ads).
     */
    private fun openPopupTab(taskId: String, opener: WebView, isUserGesture: Boolean, resultMsg: android.os.Message): Boolean {
        val tabs = taskTabs[taskId]
        val openerPage = tabs?.entries()?.firstOrNull { it.second.webView === opener }?.second
        val reason = when {
            tabs == null || openerPage == null -> "No task page"
            !popupAllowed(isUserGesture, lastActAt[taskId], System.currentTimeMillis()) -> "Pop-up without a click"
            tabs.isFull || totalTabs() >= BrowserTabSet.MAX_TOTAL_TABS -> "Tab limit reached"
            else -> null
        }
        if (reason != null) {
            BrowserTunnelManager.emitEvent(
                BrowserEvent(taskId = taskId, type = "popup_blocked", detail = reason, at = System.currentTimeMillis())
            )
            return false
        }
        val tabId = tabs!!.peekNextId()
        val view = createTabView(taskId, tabId)
        // The popup must share the opener's profile before its first load.
        if (!spaceManager.applyProfileNow(view, openerPage!!.space, openerPage.spaceKey) && openerPage.space != "owner") {
            view.destroy()
            BrowserTunnelManager.emitEvent(
                BrowserEvent(taskId = taskId, type = "popup_blocked", detail = "Space unavailable", at = System.currentTimeMillis())
            )
            return false
        }
        val page = TaskPage(
            tabId,
            view,
            domains = openerPage.domains,
            httpHosts = openerPage.httpHosts,
            space = openerPage.space,
            spaceKey = openerPage.spaceKey,
            popupUnchecked = true,
        )
        tabs.add(page)
        syncActive(taskId)
        recordStep(taskId, "Opened a new tab")
        BrowserTunnelManager.emitEvent(
            BrowserEvent(taskId = taskId, type = "tab_opened", detail = tabId, at = System.currentTimeMillis())
        )
        val transport = resultMsg.obj as WebView.WebViewTransport
        transport.webView = view
        resultMsg.sendToTarget()
        return true
    }

    private inner class ChromeClient(private val taskId: String, private val tabId: String) : WebChromeClient() {
        override fun onReceivedTitle(view: WebView, title: String?) {
            if (isActiveTab(taskId, tabId)) BrowserLiveStore.update(taskId) { LiveTaskReducer.applyPage(it, null, title) }
        }

        override fun onCloseWindow(window: WebView) {
            // window.close() from a page: drop that tab unless it is the task's last one.
            main.post {
                val tabs = taskTabs[taskId] ?: return@post
                if (tabs.size > 1 && tabs[tabId]?.webView === window) closePopupTab(taskId, tabId)
            }
        }

        /** Drives the live view's page-load bar. */
        override fun onProgressChanged(view: WebView, newProgress: Int) {
            BrowserLiveStore.update(taskId) { LiveTaskReducer.applyProgress(it, newProgress) }
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            // Deny all permission requests in AGENT mode (B3 spec)
            request.deny()
        }

        override fun onJsAlert(view: WebView?, url: String?, message: String?, result: android.webkit.JsResult): Boolean {
            val msg = message?.take(200) ?: ""
            BrowserTunnelManager.emitEvent(
                BrowserEvent(
                    taskId = taskId,
                    type = "dialog",
                    url = extractOriginAndPath(url ?: ""),
                    detail = "alert: $msg",
                    at = System.currentTimeMillis()
                )
            )
            result.confirm() // Auto-dismiss alert
            return true
        }

        override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: android.webkit.JsResult): Boolean {
            val msg = message?.take(200) ?: ""
            BrowserTunnelManager.emitEvent(
                BrowserEvent(
                    taskId = taskId,
                    type = "dialog",
                    url = extractOriginAndPath(url ?: ""),
                    detail = "confirm: $msg",
                    at = System.currentTimeMillis()
                )
            )
            result.cancel() // Auto-dismiss confirm (cancel)
            return true
        }

        override fun onJsPrompt(view: WebView?, url: String?, message: String?, defaultValue: String?, result: android.webkit.JsPromptResult): Boolean {
            val msg = message?.take(200) ?: ""
            BrowserTunnelManager.emitEvent(
                BrowserEvent(
                    taskId = taskId,
                    type = "dialog",
                    url = extractOriginAndPath(url ?: ""),
                    detail = "prompt: $msg",
                    at = System.currentTimeMillis()
                )
            )
            result.cancel() // Auto-dismiss prompt
            return true
        }

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: android.os.Message): Boolean =
            openPopupTab(taskId, view, isUserGesture, resultMsg)
    }

    /** Scope update from the supervisor (owner widened the domains): applies to every tab. */
    fun setTaskScope(taskId: String, domains: List<String>, httpHosts: Set<String>, space: String? = null, spaceKey: String? = null) {
        val apply = { page: TaskPage ->
            page.domains = domains.map { it.lowercase() }.toSet()
            page.httpHosts = httpHosts
            if (space != null) page.space = space
            if (spaceKey != null) page.spaceKey = spaceKey
        }
        val tabs = taskTabs[taskId]
        if (tabs != null) tabs.entries().forEach { apply(it.second) } else taskPages[taskId]?.let(apply)
    }

    companion object {
        const val SNAPSHOT_ASSET = "browser/pa-snapshot.js"
        const val SETTLE_ASSET = "browser/pa-settle.js"
        const val CURSOR_ASSET = "browser/pa-cursor.js"
        /** The live view's cursor glide; the act runs as the cursor lands. */
        const val CURSOR_GLIDE_MS = 420L
        const val ACT_ASSET = "browser/pa-act.js"
        const val MAX_SCREENSHOT_WIDTH = 720
        const val MAX_SCREENSHOTS = 50
        val SCREENSHOT_EXTENSIONS = setOf("jpg", "jpeg", "png")
        /** How long an act waits for a page load it may have started before calling the page settled. */
        const val ACT_NAVIGATION_GRACE_MS = 400L
        /** How long an act on a link waits for the next page (slow phones on mobile data). */
        const val ACT_NAVIGATION_TIMEOUT_MS = 10_000
        /** An act on an element that is covered or still moving tries this many times in all. */
        const val ACT_RETRY_ATTEMPTS = 4
        const val ACT_RETRY_DELAY_MS = 400L
        /** A settle poll with no answer by now was lost in a document swap; ask again. */
        const val SETTLE_POLL_WATCHDOG_MS = 1_000L
        const val SNAPSHOT_WATCHDOG_MS = 5_000L
        const val SNAPSHOT_ATTEMPTS = 3
        /** Side-effect-free page questions (cursor, mark, snapshot action, wait polls): ask twice, 2 s each. */
        const val EVAL_WATCHDOG_MS = 2_000L
        const val EVAL_ATTEMPTS = 2
        /** The act script is never re-sent; its answer is awaited this long, [ACT_SCRIPT_CHECKS] times. */
        const val ACT_SCRIPT_WATCHDOG_MS = 4_000L
        const val ACT_SCRIPT_CHECKS = 2
        /** An act answers this long before its action deadline, so the IPC and runtime deadlines never fire first. */
        const val ACT_DEADLINE_MARGIN_MS = 4_000L
        const val MIN_ACT_DEADLINE_MS = 5_000L

        const val SNAPSHOT_ACTION_ATTEMPTS = 2

        /** browser_wait budget: the runtime's timeoutMs option, else the action's own deadline. */
        internal fun waitTimeoutMs(options: JSONObject?, actionTimeoutMs: Long): Int =
            options?.optInt("timeoutMs")?.takeIf { it > 0 } ?: actionTimeoutMs.toInt().coerceIn(500, 30_000)

        /** Per-ask watchdog for a snapshot action, so both asks fit inside its deadline. */
        internal fun snapshotAttemptMs(actionTimeoutMs: Long): Long =
            ((actionTimeoutMs - 1_000L) / SNAPSHOT_ACTION_ATTEMPTS).coerceIn(1_000L, SNAPSHOT_WATCHDOG_MS)

        /** How long an act may run on the page before it answers PAGE_UNRESPONSIVE. */
        internal fun actDeadlineMs(actionTimeoutMs: Long): Long =
            (actionTimeoutMs - ACT_DEADLINE_MARGIN_MS).coerceAtLeast(MIN_ACT_DEADLINE_MS)

        /** Stand-in for an act script answer lost in the document swap the act itself caused. */
        internal fun lostAnswerActResult(actionId: String, opts: JSONObject): BrowserResult {
            val json = JSONObject().apply {
                put("ok", true)
                opts.optString("ref").takeIf { it.isNotEmpty() }?.let { put("ref", it) }
                put("kind", opts.optString("kind"))
                put("commit", opts.optBoolean("allowCommit"))
                put("answerLost", true)
            }
            return BrowserResult(actionId, ok = true, resultText = "", resultJson = json, status = "ok")
        }
        /** How long an act waits for a tab it opened to settle before snapshotting it. */
        const val NEW_TAB_SETTLE_MS = 5_000
        /** Script-opened windows are accepted only this soon after an agent act. */
        const val POPUP_AFTER_ACT_MS = 3_000L

        /** Host is an approved domain or a subdomain of one (same rule as the runtime and supervisor). */
        internal fun hostInScope(host: String, domains: Collection<String>): Boolean {
            val h = host.lowercase()
            return domains.any { d ->
                val domain = d.lowercase()
                domain.isNotEmpty() && (h == domain || h.endsWith(".$domain"))
            }
        }

        /** A new window is a real gesture, or follows an agent act closely; anything else is a pop-up ad. */
        internal fun popupAllowed(isUserGesture: Boolean, lastActAt: Long?, now: Long): Boolean =
            isUserGesture || (lastActAt != null && now - lastActAt in 0..POPUP_AFTER_ACT_MS)

        /** One line of a tab list: `* t2 Title — https://host/path` (`*` marks the active tab). */
        internal fun tabLine(tabId: String, title: String, url: String, active: Boolean): String {
            val where = when {
                url.isBlank() -> "about:blank"
                url.startsWith("about:") -> url
                else -> extractOriginAndPath(url)
            }
            val name = title.trim().take(60).ifBlank { "(untitled)" }
            return "${if (active) "*" else " "} $tabId $name — $where"
        }

        internal fun resolveMaxChars(value: String): Int? {
            return try {
                value.toInt().takeIf { it > 0 }
            } catch (_: NumberFormatException) {
                if (value.startsWith("{")) {
                    try {
                        val json = JSONObject(value)
                        json.optInt("maxChars", 0).takeIf { it > 0 }
                    } catch (_: Exception) {
                        null
                    }
                } else {
                    null
                }
            }
        }

        internal fun resolveMode(value: String): String? {
            return if (value.startsWith("{")) {
                try {
                    val json = JSONObject(value)
                    json.optString("mode").takeIf { it.isNotBlank() }
                } catch (_: Exception) {
                    null
                }
            } else {
                null
            }
        }

        /** Mark the acted element (data-pa-ref) and return its accessible name; outline 600 ms when visible. */
        internal fun markElementScript(ref: String, outline: Boolean): String {
            val safeRef = JSONObject.quote(ref)
            return "(function(){var r=$safeRef;var el=document.querySelector('[data-pa-ref=\"'+r+'\"]');" +
                "if(!el)return null;" +
                (if (outline) "var o=el.style.outline,f=el.style.outlineOffset;el.style.outline='3px solid #FFB000';el.style.outlineOffset='2px';" +
                    "setTimeout(function(){el.style.outline=o;el.style.outlineOffset=f;},600);" else "") +
                "var n=(el.getAttribute('aria-label')||el.getAttribute('placeholder')||el.innerText||el.getAttribute('title')||el.getAttribute('name')||'').trim().replace(/\\s+/g,' ');" +
                "return n.slice(0,40);})()"
        }

        internal fun decodeJsString(raw: String?): String? {
            if (raw.isNullOrBlank() || raw == "null") return null
            return try {
                JSONObject("{\"v\":$raw}").optString("v").takeIf { it.isNotBlank() }
            } catch (_: Exception) {
                null
            }
        }

        /** Verb on the live view's cursor label ("Click", "Type into", "Scroll down"). */
        internal fun cursorVerb(kind: String, value: String): String = when (kind) {
            "fill" -> "Type into"
            "select" -> "Choose"
            "check" -> "Tick"
            "press" -> if (value.isNotBlank()) "Press ${value.take(20)}" else "Press"
            "scroll" -> when (value.trim().lowercase()) {
                "up", "top" -> "Scroll up"
                "", "down", "bottom" -> "Scroll down"
                else -> if (value.trim().startsWith("-")) "Scroll up" else "Scroll down"
            }
            else -> "Click"
        }

        /** Ticker sentence for the live view ("Clicked “new”"). */
        internal fun stepSentence(kind: String, value: String, name: String?): String {
            val quoted = name?.let { "“$it”" }
            return when (kind) {
                "fill" -> if (quoted != null) "Typed into $quoted" else "Typed into a field"
                "select" -> if (value.isNotBlank()) "Chose “${value.take(40)}”" else "Chose an option"
                "check" -> if (quoted != null) "Checked $quoted" else "Checked a box"
                "press" -> if (value.isNotBlank()) "Pressed ${value.take(20)}" else "Pressed a key"
                "scroll" -> "Scrolled the page"
                else -> if (quoted != null) "Clicked $quoted" else "Clicked an element"
            }
        }

        internal fun pathLabel(url: String): String = try {
            val uri = java.net.URI(url)
            val tail = uri.rawPath.orEmpty() + (uri.rawQuery?.let { "?$it" } ?: "")
            if (tail.isBlank() || tail == "/") uri.host?.removePrefix("www.") ?: url else tail.take(40)
        } catch (_: Exception) {
            url.take(40)
        }

        internal fun actionIdForFile(id: String) = id.filter { it.isLetterOrDigit() || it == '-' }

        internal fun extractDomain(url: String): String? {
            try {
                val uri = java.net.URI(url.trim())
                return uri.host?.lowercase()
            } catch (_: Exception) {
                return null
            }
        }

        internal fun extractOriginAndPath(url: String): String {
            try {
                val uri = java.net.URI(url.trim())
                return "${uri.scheme}://${uri.host}${uri.path}"
            } catch (_: Exception) {
                return url
            }
        }
    }
}