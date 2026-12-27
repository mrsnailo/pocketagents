package com.pocketagents.supervisor

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import com.pocketagents.MainActivity
import com.pocketagents.R
import com.pocketagents.admin.RemoteAccessManager
import com.pocketagents.agent.AgentService
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.browser.BrowserAction
import com.pocketagents.browser.BrowserEvent
import com.pocketagents.browser.BrowserFrames
import com.pocketagents.browser.BrowserHostClient
import com.pocketagents.browser.BrowserTaskRegistry
import com.pocketagents.browser.BrowserTunnelManager
import com.pocketagents.browser.HandlerDelayScheduler
import com.pocketagents.browser.MessengerBrowserHostChannel
import com.pocketagents.security.AndroidProviderCredentialStore
import com.pocketagents.scheduler.AlarmScheduler
import com.pocketagents.scheduler.ScheduleMirror
import com.pocketagents.scheduler.ScheduleMirrorRepository
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.Executors
import com.pocketagents.security.AndroidGitCredentialStore
import com.pocketagents.ui.accounts.GitCredentialSync
import com.pocketagents.security.AndroidSecretVault
import com.pocketagents.security.RuntimeSecretSync

enum class LifecycleState { ASLEEP, WAKING, ACTIVE, IDLE, SLEEPING, WAITING_APPROVAL }

/**
 * Target state for a wake request, or null when the request needs no transition.
 *
 * IDLE is the one state that must promote to ACTIVE directly: the :agent process is
 * still warm, and a WAKING transition is invalid from IDLE, so asking for WAKING
 * would drop the wake and leave the idle grace timer armed to kill :agent while the
 * owner is mid-conversation.
 */
internal fun wakeTransitionFor(current: LifecycleState): LifecycleState? = when (current) {
    LifecycleState.ACTIVE -> null  // already awake; keep the warm process and watchdog
    LifecycleState.IDLE -> LifecycleState.ACTIVE
    LifecycleState.ASLEEP -> LifecycleState.WAKING
    else -> null  // WAKING/SLEEPING/WAITING_APPROVAL: mid-transition or handled elsewhere
}

/**
 * Single source of truth for the supervisor lifecycle.
 *
 * Thread-safe: [transition] and [currentState] are safe to call from any thread.
 * Invalid transitions are rejected (return false) without mutating state or throwing.
 * The [onTransition] callback fires exactly once per successful transition, outside
 * the internal lock so callbacks cannot deadlock the machine.
 */
class LifecycleStateMachine(private val onTransition: (LifecycleState, LifecycleState) -> Unit) {
    private val lock = Any()
    @Volatile private var state: LifecycleState = LifecycleState.ASLEEP

    val currentState: LifecycleState
        get() = state

    fun transition(to: LifecycleState): Boolean {
        val from: LifecycleState
        synchronized(lock) {
            if (!valid(state, to)) return false
            from = state
            state = to
        }
        onTransition(from, to)
        return true
    }

    private fun valid(from: LifecycleState, to: LifecycleState): Boolean = when (from) {
        LifecycleState.ASLEEP -> to == LifecycleState.WAKING
        LifecycleState.WAKING -> to in setOf(LifecycleState.ACTIVE, LifecycleState.SLEEPING)
        LifecycleState.ACTIVE -> to in setOf(LifecycleState.IDLE, LifecycleState.WAITING_APPROVAL, LifecycleState.SLEEPING)
        LifecycleState.IDLE -> to in setOf(LifecycleState.ACTIVE, LifecycleState.SLEEPING)
        LifecycleState.SLEEPING -> to == LifecycleState.ASLEEP
        LifecycleState.WAITING_APPROVAL -> to in setOf(LifecycleState.WAKING, LifecycleState.ASLEEP)
    }
}

class SupervisorService : Service() {

    private val handler = Handler(Looper.getMainLooper())
    /** Keystore and preference writes for restores started from a paired computer. */
    private val backupIo = java.util.concurrent.Executors.newSingleThreadExecutor { r -> Thread(r, "backup-restore").apply { isDaemon = true } }
    /** Git credentials (G1): Keystore restore + runtime persist requests, I/O off main. */
    private val gitCredentialSync by lazy {
        GitCredentialSync(AndroidGitCredentialStore(this), Executors.newSingleThreadExecutor())
    }
    /** Runtime secrets (R3): MCP tokens, OAuth state, search and mail keys, same custody. */
    private val runtimeSecretSync by lazy {
        RuntimeSecretSync(AndroidSecretVault(this), Executors.newSingleThreadExecutor())
    }
    /** Phone calendar (R3): answers the runtime's calendar requests from the calendar provider. */
    private val calendarHost by lazy {
        com.pocketagents.connections.CalendarHost(this, Executors.newSingleThreadExecutor())
    }
    private lateinit var lsm: LifecycleStateMachine
    private var watchdogRunnable: Runnable? = null
    private var idleTimerRunnable: Runnable? = null
    @Volatile private var bridgeClient: BridgeClient? = null
    @Volatile private var credentialsRestored = false
    private var credentialRestoreTimeout: Runnable? = null
    private var credentialRestoreRetry: Runnable? = null
    private var credentialRestoreAlerted = false
    @Volatile private var credentialBootstrapFailed = false
    private var credentialRestoreFailures = 0
    private var bridgePort: Int = 8788
    private var bridgeToken: String = UUID.randomUUID().toString()

    private var browserHostClient: BrowserHostClient? = null
    private var browserTunnel: BrowserTunnelManager? = null
    private var browserTaskRegistry = BrowserTaskRegistry()

    private lateinit var scheduleMirrorRepository: ScheduleMirrorRepository
    /** Settings › Remote access: the opt-in Admin Gateway for the `pa` CLI (off by default). */
    private lateinit var remoteAccess: RemoteAccessManager
    private lateinit var alarmScheduler: AlarmScheduler

    // R4 background agents: what runs unattended, the wake lock held for it, and where the owner
    // is in the app (published by the UI process). Touched on the main handler only.
    private val backgroundWork = BackgroundWork()
    @Volatile private var uiPresence = UiPresence()
    private var wakeLock: android.os.PowerManager.WakeLock? = null
    private var workActive = false
    private var agentForegroundLabel: String? = null
    private val workTick = Runnable { applyBackgroundWork() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        startForeground(SUPERVISOR_FOREGROUND_ID, buildSupervisorNotification())
        scheduleMirrorRepository = ScheduleMirrorRepository(this)
        alarmScheduler = AlarmScheduler(this, scheduleMirrorRepository)
        if (!PauseManager.isPaused) {
            alarmScheduler.arm()
        }
        val hostChannel = MessengerBrowserHostChannel(this).apply {
            // Events raised inside :browser (page loads, blocked navigations, dialogs).
            onEvent = { raw ->
                runCatching { JSONObject(raw) }.getOrNull()?.let { event ->
                    if (event.optString("type") == "page") browserTaskRegistry.updateLastUrl(event.optString("taskId"), event.optString("url"))
                    bridgeClient?.send("browser.event", event)
                }
            }
        }
        val hostClient = BrowserHostClient(hostChannel, HandlerDelayScheduler(handler))
        browserHostClient = hostClient
        hostClient.setSettingsResponseHandler { raw ->
            // Forward settings response to runtime
            bridgeClient?.send("browser.settings.response", JSONObject(raw))
        }
        val power = getSystemService(android.os.PowerManager::class.java)
        val keyguard = getSystemService(android.app.KeyguardManager::class.java)
        browserTunnel = BrowserTunnelManager(
            executor = hostClient,
            deviceState = { !(power?.isInteractive ?: true) to (keyguard?.isKeyguardLocked ?: false) },
            scheduler = HandlerDelayScheduler(handler),
            onResult = { result ->
                bridgeClient?.send("browser.result", BrowserFrames.resultToJson(result))
            },
            onWaitingBrowser = { actionId ->
                // An agent's browser step waits for the phone to be on and unlocked. (This used to
                // look the action id up as a task id, so the alert never showed.)
                postAlert(
                    id = ALERT_BROWSER_WAITING_ID + actionId.hashCode(),
                    title = "Browser waiting",
                    text = "Agent is waiting to continue browsing — unlock to continue",
                )
            },
        )
        BrowserTunnelManager.setEventCallback { event ->
            bridgeClient?.send("browser.event", JSONObject().apply {
                put("taskId", event.taskId)
                put("type", event.type)
                event.url?.let { put("url", it) }
                event.title?.let { put("title", it) }
                event.detail?.let { put("detail", it) }
                put("at", event.at)
            })
        }
        lsm = LifecycleStateMachine { from, to ->
            Log.i(TAG, "state $from -> $to")
            publishLifecycle(to)
            onTransition(from, to)
        }
        // Register screen/lock/background receivers for browser screen-off policy
        registerScreenStateReceivers()
        remoteAccess = RemoteAccessManager(
            context = this,
            runtimeState = { lsm.currentState.name },
            runtimeReady = {
                val state = lsm.currentState
                credentialsRestored && bridgeClient?.isConnected() == true &&
                    (state == LifecycleState.ACTIVE || state == LifecycleState.IDLE)
            },
            wakeRuntime = { handler.post { wakeForRemoteAccess() } },
            bridgeEndpoint = { bridgePort to bridgeToken },
        )
    }

    /**
     * A paired computer needs the runtime (a forwarded frame arrived while it sleeps).
     * Same transitions as an owner wake; a paused node stays paused, and WAITING_APPROVAL
     * wakes so asks can be answered from `pa asks`.
     */
    private fun wakeForRemoteAccess() {
        if (PauseManager.isPaused) {
            Log.w(TAG, "remote access wake while execution paused; not waking")
            return
        }
        when (lsm.currentState) {
            LifecycleState.WAITING_APPROVAL -> lsm.transition(LifecycleState.WAKING)
            else -> wakeTransitionFor(lsm.currentState)?.let { lsm.transition(it) }
        }
    }

    private fun isDebuggable(): Boolean =
        (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Per-launch token stays the default; in debug builds only, an explicit extra lets on-device/emulator
        // acceptance pair the supervisor with a host runtime reached via `adb reverse`.
        if (isDebuggable()) {
            intent?.getStringExtra(EXTRA_BRIDGE_TOKEN)?.takeIf { it.isNotBlank() }?.let { bridgeToken = it }
            intent?.getIntExtra(EXTRA_BRIDGE_PORT, 0)?.takeIf { it > 0 }?.let { bridgePort = it }
        }
        Log.i(TAG, "SUPERVISOR_BRIDGE_CONFIG port=$bridgePort tokenConfigured=${bridgeToken.isNotEmpty()}")
        if (intent != null && remoteAccess.handle(intent)) return START_STICKY
        val action = intent?.action
        val handled = when (action) {
            ACTION_PAUSE -> {
                PauseManager.pause()
                alarmScheduler.cancel()
                when (lsm.currentState) {
                    LifecycleState.ACTIVE, LifecycleState.IDLE, LifecycleState.WAKING -> lsm.transition(LifecycleState.SLEEPING)
                    LifecycleState.WAITING_APPROVAL -> lsm.transition(LifecycleState.ASLEEP)
                    else -> true
                }
            }
            ACTION_RESUME -> {
                PauseManager.resume()
                alarmScheduler.arm()
                true
            }
            ACTION_UI_PRESENCE -> {
                intent?.let(::onUiPresence)
                true
            }
            ACTION_WAKE -> {
                if (!PauseManager.isPaused && intent?.hasExtra(com.pocketagents.scheduler.AlarmReceiver.EXTRA_NEXT_RUN) == true) onScheduleAlarm()
                if (PauseManager.isPaused) {
                    Log.w(TAG, "wake requested while execution paused; dropping wake")
                    false
                } else if (lsm.currentState == LifecycleState.WAKING && credentialBootstrapFailed) {
                    // An explicit owner key save/wake retries a failed bootstrap immediately.
                    credentialRestoreFailures = 0
                    connectBridge()
                    true
                } else {
                    when (val target = wakeTransitionFor(lsm.currentState)) {
                        null -> lsm.currentState == LifecycleState.ACTIVE
                        else -> lsm.transition(target)
                    }
                }
            }
            ACTION_RUNTIME_READY -> {
                val transitioned = credentialsRestored && lsm.transition(LifecycleState.ACTIVE)
                if (transitioned && PauseManager.isPaused) {
                    Log.w(TAG, "runtime ready while paused; putting to sleep")
                    lsm.transition(LifecycleState.SLEEPING)
                }
                transitioned
            }
            ACTION_QUEUE_EMPTY -> lsm.transition(LifecycleState.IDLE)
            ACTION_APPROVAL_REQUESTED -> lsm.transition(LifecycleState.WAITING_APPROVAL)
            ACTION_DECISION -> {
                if (PauseManager.isPaused) {
                    Log.w(TAG, "decision while paused; dropping wake transition")
                    false
                } else {
                    lsm.transition(LifecycleState.WAKING)
                }
            }
            ACTION_APPROVE -> {
                sendApprovalDecision(intent, "approve")
            }
            ACTION_REJECT -> {
                sendApprovalDecision(intent, "reject")
            }
            ACTION_SLEEP -> lsm.transition(LifecycleState.SLEEPING)
            null -> false
            else -> {
                Log.w(TAG, "unknown intent action: $action")
                false
            }
        }
        if (!handled) Log.w(TAG, "transition rejected for action: $action")
        return START_STICKY
    }

    override fun onDestroy() {
        handler.removeCallbacks(workTick)
        releaseWorkWakeLock()
        remoteAccess.shutdown()
        disarmWatchdog()
        disarmIdleTimer()
        unregisterScreenStateReceivers()
        browserHostClient?.shutdown()
        shutdownAgent()
        super.onDestroy()
    }

    private val screenStateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val action = intent?.action
            when (action) {
                Intent.ACTION_SCREEN_OFF -> {
                    browserTunnel?.setScreenOff(true)
                    browserTunnel?.setLocked(true)
                }
                Intent.ACTION_SCREEN_ON -> {
                    browserTunnel?.setScreenOff(false)
                    // No keyguard showing (lock delay, Smart Lock, no lock): no USER_PRESENT will follow.
                    if (getSystemService(android.app.KeyguardManager::class.java)?.isKeyguardLocked == false) {
                        browserTunnel?.setLocked(false)
                    }
                }
                Intent.ACTION_USER_PRESENT -> {
                    browserTunnel?.setLocked(false)
                    browserTunnel?.setScreenOff(false)
                }
            }
        }
    }

    private fun registerScreenStateReceivers() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        registerReceiver(screenStateReceiver, filter, RECEIVER_NOT_EXPORTED)
    }

    private fun unregisterScreenStateReceivers() {
        try {
            unregisterReceiver(screenStateReceiver)
        } catch (_: Exception) {
            // Already unregistered
        }
    }

    /** Invoked by the state machine after every successful transition. */
    private fun onTransition(from: LifecycleState, to: LifecycleState) {
        when (to) {
            LifecycleState.WAKING -> {
                credentialRestoreAlerted = false
                credentialRestoreFailures = 0
                credentialBootstrapFailed = false
                disarmIdleTimer()
                startAgentService()
                connectBridge()
            }
            LifecycleState.ACTIVE -> {
                disarmIdleTimer()
                armWatchdog()
            }
            LifecycleState.IDLE -> {
                // The :agent process stays warm (service + bridge left running) so a
                // follow-up message inside the grace window resumes with 0 ms cold
                // start; the timer below only fires if the owner stays quiet.
                disarmWatchdog()
                armIdleTimer()
            }
            LifecycleState.WAITING_APPROVAL -> {
                disarmWatchdog()
                disarmIdleTimer()
                shutdownAgent()
                backgroundWork.onRuntimeStopped()
                applyBackgroundWork()
            }
            LifecycleState.SLEEPING -> {
                disarmWatchdog()
                disarmIdleTimer()
                shutdownAgent()
                backgroundWork.onRuntimeStopped()
                applyBackgroundWork()
                handler.post { lsm.transition(LifecycleState.ASLEEP) }
            }
            LifecycleState.ASLEEP -> {
                disarmWatchdog()
                disarmIdleTimer()
            }
        }
    }

    /**
     * Publishes the lifecycle state for the UI, which runs in a different process
     * (`:main` vs the default process), so a companion field is not visible to it.
     */
    private fun publishLifecycle(state: LifecycleState) {
        currentLifecycle = state.name
        try {
            File(filesDir, STATE_FILE).writeText(state.name)
        } catch (e: Exception) {
            Log.w(TAG, "failed to publish lifecycle state: ${e.message}")
        }
    }

    private fun armIdleTimer() {
        disarmIdleTimer()
        val r = Runnable {
            if (lsm.currentState == LifecycleState.IDLE) {
                Log.i(TAG, "Idle grace timeout reached -> transitioning to SLEEPING")
                lsm.transition(LifecycleState.SLEEPING)
            }
        }
        idleTimerRunnable = r
        handler.postDelayed(r, IDLE_GRACE_TIMEOUT_MS)
    }

    private fun disarmIdleTimer() {
        idleTimerRunnable?.let { handler.removeCallbacks(it) }
        idleTimerRunnable = null
    }

    private var runtimeRecoveryAttempts = 0
    private var runtimeRecoveryPending = false

    /**
     * The runtime should be up (ACTIVE/IDLE) but its bridge dropped: Android may have
     * killed :agent (memory pressure) or it crashed. Restart it with backoff
     * (1 s, 2 s, 4 s … 30 s) until the bridge is ready again; a deliberate sleep or
     * shutdown changes state or replaces the client first, which cancels this.
     */
    private fun scheduleRuntimeRecovery(client: BridgeClient) {
        if (runtimeRecoveryPending) return
        runtimeRecoveryPending = true
        val delayMs = (1_000L shl runtimeRecoveryAttempts.coerceAtMost(5)).coerceAtMost(30_000L)
        runtimeRecoveryAttempts++
        handler.postDelayed({
            runtimeRecoveryPending = false
            val state = lsm.currentState
            if (bridgeClient !== client || client.isConnected()) return@postDelayed
            if (state != LifecycleState.ACTIVE && state != LifecycleState.IDLE) return@postDelayed
            Log.w(TAG, "Runtime unreachable while $state; restarting :agent (attempt $runtimeRecoveryAttempts)")
            startAgentService()
            connectBridge()
            // A refused first connect may not report a disconnect; verify and retry.
            handler.postDelayed({
                val next = bridgeClient
                if (next != null && !next.isConnected()) scheduleRuntimeRecovery(next)
            }, 15_000L)
        }, delayMs)
    }

    private fun startAgentService() {
        Log.i(TAG, "Starting :agent service on port $bridgePort")
        Log.i(TAG, "SUPERVISOR_BRIDGE_CONFIG port=$bridgePort tokenConfigured=${bridgeToken.isNotEmpty()}")
        val intent = Intent(this, AgentService::class.java).apply {
            putExtra(AgentService.EXTRA_PORT, bridgePort)
            putExtra(AgentService.EXTRA_TOKEN, bridgeToken)
        }
        startService(intent)
    }

    private fun shutdownAgent() {
        disconnectBridge()
        stopAgentService()
    }

    private fun stopAgentService() {
        Log.i(TAG, "Stopping :agent service")
        stopService(Intent(this, AgentService::class.java))
    }

    private fun connectBridge() {
        disconnectBridge()
        val client = BridgeClient("ws://127.0.0.1:$bridgePort", bridgeToken, followPublishedToken = false)
        val pendingCredentials = mutableSetOf<String>()
        val restoreFailed = AtomicBoolean(false)
        val failureReported = AtomicBoolean(false)
        credentialBootstrapFailed = false
        fun reportRestoreFailure(diagnostic: String) {
            if (!failureReported.compareAndSet(false, true)) return
            credentialBootstrapFailed = true
            Log.w(TAG, diagnostic)
            handler.post {
                if (bridgeClient !== client) return@post
                if (!credentialRestoreAlerted) {
                    credentialRestoreAlerted = true
                    alertOwner("Provider keys could not be restored. Open Settings to reconnect.")
                }
                credentialRestoreFailures++
                if (credentialRestoreFailures >= 5) {
                    // Never leave a failed native credential bootstrap permanently WAKING.
                    // Owner repair/save can explicitly wake a fresh attempt after suspension.
                    if (lsm.currentState == LifecycleState.WAKING) lsm.transition(LifecycleState.SLEEPING)
                    return@post
                }
                credentialRestoreRetry?.let(handler::removeCallbacks)
                val retry = Runnable {
                    if (bridgeClient === client && !credentialsRestored && lsm.currentState == LifecycleState.WAKING) {
                        connectBridge()
                    }
                }
                credentialRestoreRetry = retry
                handler.postDelayed(retry, 5_000L)
            }
        }
        fun finishBootstrap() {
            handler.post {
                if (bridgeClient !== client || restoreFailed.get() || !client.isConnected()) return@post
                credentialRestoreTimeout?.let(handler::removeCallbacks)
                credentialRestoreTimeout = null
                credentialsRestored = true
                credentialBootstrapFailed = false
                credentialRestoreFailures = 0
                Log.i(TAG, "Bridge credential bootstrap complete -> transition ACTIVE")
                if (lsm.transition(LifecycleState.ACTIVE)) {
                    if (PauseManager.isPaused) lsm.transition(LifecycleState.SLEEPING)
                    else client.send("schedule.dispatch_due", JSONObject())
                }
            }
        }
        bridgeClient = client
        client.apply {
            onReady = ready@{
                if (bridgeClient !== client) return@ready
                runtimeRecoveryAttempts = 0
                credentialsRestored = false
                restoreFailed.set(false)
                pendingCredentials.clear()
                // OkHttp invokes ready off main. Native custody stays in Keystore;
                // the authenticated loopback bridge receives only runtime-memory copies.
                val keys = try {
                    AndroidProviderCredentialStore(this@SupervisorService).loadAll()
                } catch (_: Exception) {
                    restoreFailed.set(true)
                    reportRestoreFailure("PROVIDER_CREDENTIAL_RESTORE_FAILED")
                    return@ready
                }
                val gitCredentials = try {
                    gitCredentialSync.loadForRestore()
                } catch (_: Exception) {
                    restoreFailed.set(true)
                    reportRestoreFailure("GIT_CREDENTIAL_RESTORE_FAILED")
                    return@ready
                }
                // MCP tokens, OAuth state, web-search keys and the mail password.
                val runtimeSecrets = try {
                    runtimeSecretSync.loadForRestore()
                } catch (_: Exception) {
                    restoreFailed.set(true)
                    reportRestoreFailure("RUNTIME_SECRET_RESTORE_FAILED")
                    return@ready
                }
                if (bridgeClient !== client) return@ready
                pendingCredentials.addAll(keys.keys.map { "${it}_api_key" })
                pendingCredentials.addAll(gitCredentials.keys)
                pendingCredentials.add(RuntimeSecretSync.RESTORE_PENDING)
                for ((provider, key) in keys) {
                    client.send("secrets.set", JSONObject().put("name", "${provider}_api_key").put("value", key))
                }
                gitCredentialSync.sendRestore(client, gitCredentials)
                // Refreshed GitHub tokens come back here for Keystore storage.
                gitCredentialSync.attach(client)
                // Restore first, then attach: the runtime writes back only what changes later.
                runtimeSecretSync.sendRestore(client, runtimeSecrets)
                runtimeSecretSync.attach(client)
                calendarHost.attach(client)
                if (pendingCredentials.isEmpty()) {
                    finishBootstrap()
                } else {
                    val timeout = Runnable {
                        if (bridgeClient === client && !credentialsRestored) {
                            restoreFailed.set(true)
                            reportRestoreFailure("PROVIDER_CREDENTIAL_RESTORE_ACK_TIMEOUT")
                        }
                    }
                    credentialRestoreTimeout = timeout
                    handler.postDelayed(timeout, 10_000L)
                }
            }
            onError = { code, msg, retryable ->
                Log.w(TAG, "Bridge error $code: $msg (retryable=$retryable)")
            }
            onMessage = message@{ type, payload, seq ->
                if (bridgeClient !== client) return@message
                if (gitCredentialSync.handleFrame(client, type, payload)) return@message
                if (runtimeSecretSync.handleFrame(client, type, payload)) return@message
                if (calendarHost.handleFrame(client, type, payload)) return@message
                Log.d(TAG, "Bridge message received: $type (seq=$seq)")
                when (type) {
                    "secrets.restored" -> {
                        if (RuntimeSecretSync.RESTORE_PENDING in pendingCredentials) {
                            if (payload.optBoolean("ok", false)) {
                                pendingCredentials.remove(RuntimeSecretSync.RESTORE_PENDING)
                                if (pendingCredentials.isEmpty() && !restoreFailed.get()) finishBootstrap()
                            } else {
                                restoreFailed.set(true)
                                reportRestoreFailure("RUNTIME_SECRET_RESTORE_REJECTED")
                            }
                        }
                    }
                    "secrets.set" -> {
                        val name = payload.optString("name", "")
                        if (name in pendingCredentials) {
                            if (payload.optBoolean("ok", false)) {
                                pendingCredentials.remove(name)
                                if (pendingCredentials.isEmpty() && !restoreFailed.get()) finishBootstrap()
                            } else {
                                restoreFailed.set(true)
                                reportRestoreFailure("PROVIDER_CREDENTIAL_RESTORE_REJECTED")
                            }
                        }
                    }
                    "schedule.sync" -> {
                        handleScheduleSync(payload)
                    }
                    // A restore started from a paired computer (`pa workspace import`): the runtime
                    // hands provider keys and app preferences to the app only, never to the device.
                    "workspace.import.providerKeys" -> {
                        val keys = payload.optJSONObject("providerKeys")
                        if (keys != null) backupIo.execute {
                            val store = AndroidProviderCredentialStore(this@SupervisorService)
                            for (provider in keys.keys()) {
                                val key = keys.opt(provider) as? String ?: continue
                                try { store.save(provider, key) } catch (_: Exception) { Log.w(TAG, "Restored key for $provider could not be saved") }
                            }
                        }
                    }
                    "workspace.import.appPrefs" -> {
                        val prefs = payload.optJSONObject("appPrefs")
                        if (prefs != null) backupIo.execute {
                            runCatching { com.pocketagents.ui.backup.BackupAppPrefs.apply(this@SupervisorService, com.pocketagents.ui.backup.BackupAppPrefs.fromJson(prefs)) }
                        }
                    }
                    "health.paused" -> {
                        val isPaused = payload.optBoolean("isPaused", false)
                        if (isPaused) PauseManager.pause() else PauseManager.resume()
                    }
                    "approval.request" -> {
                        val agentId = payload.optString("agentId").takeIf { it.isNotBlank() }
                        val sessionId = payload.optString("sessionId").takeIf { it.isNotBlank() }
                        // R4: the screen state comes from the UI process (UiPresence); this process
                        // cannot see ForegroundUiState.
                        if (!isScreenInteractive() || uiPresence.shouldNotifyApproval(agentId, sessionId)) {
                            postApprovalNotification(payload)
                        }
                    }
                    "turns.activity" -> {
                        val running = BackgroundWork.parseActivity(payload)
                        handler.post {
                            backgroundWork.onActivity(running)
                            applyBackgroundWork()
                        }
                    }
                    "turn.finished" -> {
                        val notice = ReplyNotices.from(payload, if (isScreenInteractive()) uiPresence else uiPresence.copy(resumed = false))
                        if (notice != null) handler.post { postReplyNotification(notice) }
                    }
                    "approval.decided", "approval.expired" -> {
                        val approvalId = payload.optString("approvalId", "")
                        if (approvalId.isNotEmpty()) cancelApprovalNotification(approvalId)
                    }
                    "browser.action" -> {
                        val action = BrowserFrames.actionFromJson(payload)
                        handler.post { submitBrowserAction(action) }
                    }
                    "browser.task" -> {
                        browserTaskRegistry.apply(payload)
                        // If task is opened/updated, inject its scope into the executor via Messenger
                        val taskId = payload.optString("taskId", "")
                        val op = payload.optString("op", "")
                        if (op == "open" || op == "update") {
                            val task = browserTaskRegistry.getTask(taskId)
                            task?.let { scope ->
                                val msg = JSONObject().apply {
                                    put("type", "task_scope")
                                    put("taskId", scope.taskId)
                                    put("domains", JSONArray(scope.domains))
                                    put("expiresAt", scope.expiresAt)
                                    put("approvalId", scope.approvalId)
                                    put("httpHosts", JSONArray(scope.httpHosts))
                                }
                                // Send to :browser via Messenger (handled by MessengerBrowserHostChannel)
                                browserHostClient?.sendTaskScope(scope.taskId, msg.toString())
                            }
                        }
                    }
                    "browser.tasks.sync" -> {
                        // Supervisor sends all non-closed tasks to runtime
                        val tasks = browserTaskRegistry.getAllTasks()
                        for (task in tasks) {
                            val taskJson = JSONObject().apply {
                                put("taskId", task.taskId)
                                put("op", "open")
                                put("domains", JSONArray(task.domains))
                                put("space", "owner")
                                put("status", if (task.active) "active" else "closed")
                                put("expiresAt", task.expiresAt)
                                put("approvalId", task.approvalId)
                                put("httpHosts", JSONArray(task.httpHosts))
                            }
                            bridgeClient?.send("browser.task", taskJson)
                        }
                    }
                    "browser.settings.cookies.request" -> requestBrowserSettings(
                        hostType = "settings_cookies",
                        requestId = payload.optString("requestId", ""),
                        replyType = "browser.settings.cookies.response",
                        failure = { code -> JSONObject().put("domains", JSONArray()).put("error", code) },
                    )
                    "browser.settings.clearSpace.request" -> requestBrowserSettings(
                        hostType = "settings_clear_space",
                        requestId = payload.optString("requestId", ""),
                        replyType = "browser.settings.clearSpace.response",
                        failure = { code -> JSONObject().put("ok", false).put("error", code) },
                    ) { put("space", payload.optString("space", "")) }
                    "browser.settings.clearData.request" -> requestBrowserSettings(
                        hostType = "settings_clear_data",
                        requestId = payload.optString("requestId", ""),
                        replyType = "browser.settings.clearData.response",
                        failure = { code -> JSONObject().put("ok", false).put("error", code) },
                    )
                    "browser.settings.capabilities.request" -> requestBrowserSettings(
                        hostType = "settings_capabilities",
                        requestId = payload.optString("requestId", ""),
                        replyType = "browser.settings.capabilities.response",
                        failure = { code -> JSONObject().put("error", if (code == "TIMEOUT") code else "BROWSER_HOST_UNAVAILABLE") },
                    )
                    "browser.mode" -> {
                        val taskId = payload.optString("taskId", "")
                        val mode = payload.optString("mode", "")
                        val reason = payload.optString("reason", "")
                        val note = payload.optString("note", "")
                        val at = payload.optLong("at", System.currentTimeMillis())
                        browserTaskRegistry.applyMode(payload)
                        // If mode is HUMAN or PAUSED, forward to :browser to update its state
                        browserHostClient?.sendTaskScope(taskId, JSONObject().apply {
                            put("type", "task_mode")
                            put("taskId", taskId)
                            put("mode", mode)
                            put("reason", reason)
                            put("note", note)
                            put("at", at)
                        }.toString())
                    }
                    "browser.takeover" -> {
                        val taskId = payload.optString("taskId", "")
                        // Agent requested takeover: notify with a deep link straight into the live view.
                        val fallback = com.pocketagents.browser.TakeoverCopy.notification(
                            agentName = payload.optString("agentName"),
                            reason = payload.optString("reason"),
                            message = payload.optString("message"),
                            domain = payload.optString("domain").ifBlank { browserTaskRegistry.getTask(taskId)?.domains?.firstOrNull().orEmpty() },
                        )
                        // Runtime-provided copy wins (B8 contract).
                        val copy = Pair(
                            payload.optString("notificationTitle").ifBlank { fallback.first },
                            payload.optString("notificationText").ifBlank { fallback.second },
                        )
                        postBrowserAlert(
                            id = ALERT_TAKEOVER_ID + taskId.hashCode(),
                            title = copy.first,
                            text = copy.second,
                            taskId = taskId,
                            agentName = payload.optString("agentName"),
                            reason = payload.optString("reason"),
                        )
                    }
                    "schedule.dispatched" -> {
                        // R4: each run reports itself (turn.finished); nothing to post here.
                        val count = payload.optInt("count", 0)
                        handler.post {
                            backgroundWork.onDispatched(count)
                            applyBackgroundWork()
                        }
                    }
                }
                handler.post {
                    if (lsm.currentState == LifecycleState.ACTIVE) {
                        armWatchdog()
                    }
                }
            }
            onDisconnected = {
                restoreFailed.set(true)
                if (bridgeClient === client) credentialsRestored = false
                Log.i(TAG, "Bridge disconnected")
                if (bridgeClient === client) handler.post { scheduleRuntimeRecovery(client) }
            }
        }
        bridgeClient?.connect()
    }

    /**
     * Runtime-dispatched browser actions are either read-only or carry the
     * approvalId of an owner decision. Anything else would park at the head of
     * the tunnel queue forever, so it is refused here instead.
     */
    private fun submitBrowserAction(action: BrowserAction) {
        val tunnel = browserTunnel ?: return
        if (action.actionId.isEmpty()) return

        // Check task scope before submitting
        if (action.taskId != null) {
            val error = browserTaskRegistry.check(action, browserTaskRegistry.getTask(action.taskId!!)?.lastUrl)
            if (error != null) {
                bridgeClient?.send(
                    "browser.result",
                    BrowserFrames.resultToJson(BrowserFrames.error(action.actionId, error)),
                )
                return
            }
        }

        val readOnly = action.action == "snapshot" || action.action == "screenshot" || action.action == "wait" || action.action == "close"
        if (!readOnly && action.approvalId == null) {
            bridgeClient?.send(
                "browser.result",
                BrowserFrames.resultToJson(BrowserFrames.error(action.actionId, "APPROVAL_REQUIRED")),
            )
            return
        }
        tunnel.submit(action)
    }

    private fun disconnectBridge() {
        credentialsRestored = false
        credentialRestoreTimeout?.let(handler::removeCallbacks)
        credentialRestoreTimeout = null
        credentialRestoreRetry?.let(handler::removeCallbacks)
        credentialRestoreRetry = null
        bridgeClient?.disconnect()
        bridgeClient = null
    }

    /** Arms the 10-minute watchdog; only meaningful while ACTIVE. */
    private fun armWatchdog() {
        disarmWatchdog()
        val r = Runnable {
            if (lsm.currentState == LifecycleState.ACTIVE) {
                Log.w(TAG, "watchdog: 10 minutes without progress -> force stop")
                if (lsm.transition(LifecycleState.SLEEPING)) {
                    stopAgentRuntime()
                    alertOwner("Agent stopped: no progress within watchdog timeout")
                }
            }
        }
        watchdogRunnable = r
        handler.postDelayed(r, WATCHDOG_TIMEOUT_MS)
    }

    /** Disarms (cancels) any pending watchdog. Safe to call when not armed. */
    private fun disarmWatchdog() {
        watchdogRunnable?.let { handler.removeCallbacks(it) }
        watchdogRunnable = null
    }

    private fun handleScheduleSync(payload: JSONObject) {
        val schedulesArray = payload.optJSONArray("schedules") ?: return
        val mirrors = mutableListOf<ScheduleMirror>()
        for (i in 0 until schedulesArray.length()) {
            val item = schedulesArray.optJSONObject(i) ?: continue
            val id = item.optString("id") ?: continue
            val projectId = item.optString("projectId") ?: continue
            val agentId = item.optString("agentId") ?: continue
            val nextRun = item.optLong("nextRun", -1L)
            val enabled = item.optBoolean("enabled", false)
            val wakePolicy = item.optString("wakePolicy", "wake_and_ask")
            mirrors.add(ScheduleMirror(id, projectId, agentId, nextRun, enabled, wakePolicy))
        }
        scheduleMirrorRepository.upsertSync(mirrors)
        alarmScheduler.arm()
        Log.i(TAG, "schedule.sync applied ${mirrors.size} entries, alarm re-armed")
    }

    private fun createNotificationChannel() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            "PocketAgents Supervisor",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Keeps the PocketAgents supervisor alive across process sleep"
            enableLights(false)
            enableVibration(false)
        }
        manager.createNotificationChannel(channel)

        val alerts = NotificationChannel(
            CHANNEL_ALERTS_ID,
            "PocketAgents Alerts",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Approval requests and background job results"
            enableLights(true)
            enableVibration(true)
        }
        manager.createNotificationChannel(alerts)

        val replies = NotificationChannel(
            CHANNEL_REPLIES_ID,
            "Agent replies",
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = "An agent answered while you were away, or a scheduled run finished"
        }
        manager.createNotificationChannel(replies)
    }

    private fun buildSupervisorNotification(): Notification {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentIntent = PendingIntent.getActivity(
            this, 0, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("PocketAgents Supervisor")
            .setContentText("Agent lifecycle supervisor running")
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setPriority(Notification.PRIORITY_LOW)
            .build()
    }

    /** Triggered by the watchdog: asks the :agent runtime to stop and alerts the owner. */
    private fun stopAgentRuntime() {
        Log.w(TAG, "stopAgentRuntime: stopping :agent process due to watchdog timeout")
        shutdownAgent()
    }

    /** Alerts the owner that the watchdog forced a stop. */
    private fun alertOwner(message: String) {
        Log.w(TAG, "alertOwner: $message")
        postAlert(
            id = ALERT_WATCHDOG_ID,
            title = "PocketAgents supervisor",
            text = message,
        )
    }

    /** True when the screen is turned on / interactive. */
    private fun isScreenInteractive(): Boolean {
        return try {
            val powerManager = getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
            powerManager?.isInteractive ?: true
        } catch (_: Exception) {
            true
        }
    }

    private fun postApprovalNotification(payload: JSONObject) {
        val approvalId = payload.optString("approvalId", "")
        if (approvalId.isEmpty()) return
        val toolName = payload.optString("toolName", "")
        // §6.4.3: human copy ("Let Research Scout browse news.ycombinator.com?"), never raw kinds.
        val (title, summary) = com.pocketagents.approvals.AskCopy.notification(
            kind = payload.optString("kind"),
            toolName = toolName,
            summary = payload.optString("summary", ""),
            payload = payload.optJSONObject("payload"),
            agentName = payload.optString("agentName").takeIf { it.isNotBlank() },
            prompt = payload.optString("prompt").takeIf { it.isNotBlank() },
        )
        val notificationId = NotificationActionReceiver.notificationIdFor(approvalId)

        val approve = notificationAction(
            NotificationActionReceiver.ACTION_APPROVE,
            "APPROVE",
            approvalId,
            notificationId,
            requestOffset = 0,
        )
        val reject = notificationAction(
            NotificationActionReceiver.ACTION_REJECT,
            "REJECT",
            approvalId,
            notificationId,
            requestOffset = 1,
        )

        // R4: tapping opens the ask itself (Asks), not just the app.
        val contentIntent = deepLinkIntent(DeepLinks.asks(approvalId), notificationId)

        val notification = Notification.Builder(this, CHANNEL_ALERTS_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(summary)
            .setStyle(Notification.BigTextStyle().bigText(summary))
            .setContentIntent(contentIntent)
            .setAutoCancel(true)
            .setPriority(Notification.PRIORITY_HIGH)
            .apply {
                // An expired ask cannot be answered: the notification goes with it.
                val left = payload.optLong("expiresAt", 0L) - System.currentTimeMillis()
                if (left > 0) setTimeoutAfter(left)
            }
            .apply {
                // R6: a self-setup change is reviewed in full (text, diff, host, tools) before it
                // is approved, so its notification only opens the ask; Reject stays.
                if (!com.pocketagents.approvals.AskCopy.isSetupAsk(payload.optString("kind"))) addAction(approve)
            }
            .addAction(reject)
            .build()

        notifySafely(notificationId, notification)
        Log.i(TAG, "approval notification posted for $approvalId")
    }

    private fun notificationAction(
        action: String,
        label: String,
        approvalId: String,
        notificationId: Int,
        requestOffset: Int,
    ): Notification.Action {
        val intent = Intent(this, NotificationActionReceiver::class.java).apply {
            this.action = action
            putExtra(NotificationActionReceiver.EXTRA_APPROVAL_ID, approvalId)
            putExtra(NotificationActionReceiver.EXTRA_NOTIFICATION_ID, notificationId)
        }
        val pending = PendingIntent.getBroadcast(
            this,
            notificationId * 2 + requestOffset,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Action.Builder(
            android.graphics.drawable.Icon.createWithResource(this, R.drawable.ic_notification),
            label,
            pending,
        ).build()
    }

    private fun sendApprovalDecision(intent: Intent, decision: String): Boolean {
        val approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID)
        if (approvalId.isNullOrEmpty()) {
            Log.w(TAG, "approval decision without approval id; dropping")
            return false
        }
        val eventId = intent.getStringExtra(EXTRA_EVENT_ID) ?: UUID.randomUUID().toString()
        val payload = JSONObject().apply {
            put("approvalId", approvalId)
            put("decision", decision)
            put("eventId", eventId)
        }
        bridgeClient?.send("approval.decide", payload)
        cancelApprovalNotification(approvalId)
        Log.i(TAG, "approval decision '$decision' sent for $approvalId")
        return true
    }

    private fun cancelApprovalNotification(approvalId: String) {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.cancel(NotificationActionReceiver.notificationIdFor(approvalId))
    }

    // ---------------------------------------------------------------- R4 background agents

    /** A `pocketagents://` link for MainActivity, as a notification tap. */
    private fun deepLinkIntent(link: String, requestCode: Int): PendingIntent =
        PendingIntent.getActivity(
            this,
            requestCode,
            Intent(this, MainActivity::class.java)
                .setAction(Intent.ACTION_VIEW)
                .setData(android.net.Uri.parse(link))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    /** "Agent replied": one per chat, opens that chat. */
    private fun postReplyNotification(notice: ReplyNotice) {
        val notification = Notification.Builder(this, CHANNEL_REPLIES_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(notice.title)
            .setContentText(notice.text)
            .setStyle(Notification.BigTextStyle().bigText(notice.text))
            .setContentIntent(deepLinkIntent(notice.deepLink, notice.id))
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .build()
        notifySafely(notice.id, notification)
        Log.i(TAG, "REPLY_NOTIFICATION posted id=${notice.id}")
    }

    /** The UI process says where the owner is (resumed, screen, chat). */
    private fun onUiPresence(intent: Intent) {
        val presence = UiPresence(
            resumed = intent.getBooleanExtra(EXTRA_UI_RESUMED, false),
            destination = intent.getStringExtra(EXTRA_UI_DESTINATION),
            agentId = intent.getStringExtra(EXTRA_UI_AGENT),
            sessionId = intent.getStringExtra(EXTRA_UI_SESSION),
        )
        uiPresence = presence
        // The owner came back while the runtime idles: keep it warm instead of letting it sleep.
        if (presence.resumed && lsm.currentState == LifecycleState.IDLE) lsm.transition(LifecycleState.ACTIVE)
        if (presence.resumed && presence.destination == "chat" && presence.sessionId != null) {
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(ReplyNotices.notificationId(presence.sessionId))
        }
    }

    /**
     * An exact alarm fired for due schedules. Hold the phone awake until the runs start; a
     * runtime that is already up dispatches now (the wake transition only dispatches when it starts).
     */
    private fun onScheduleAlarm() {
        Log.i(TAG, "SCHEDULE_ALARM state=${lsm.currentState}")
        backgroundWork.onAlarmWake(System.currentTimeMillis())
        applyBackgroundWork()
        val state = lsm.currentState
        val client = bridgeClient
        if ((state == LifecycleState.ACTIVE || state == LifecycleState.IDLE) && credentialsRestored && client?.isConnected() == true) {
            if (state == LifecycleState.IDLE) lsm.transition(LifecycleState.ACTIVE)
            client.send("schedule.dispatch_due", JSONObject())
        }
    }

    /**
     * Keep the phone awake and `:agent` in the foreground while an agent works unattended;
     * release both when it is done, and let an unwatched runtime go idle (then sleep).
     */
    private fun applyBackgroundWork() {
        handler.removeCallbacks(workTick)
        val busy = backgroundWork.busy(System.currentTimeMillis())
        val runtimeUp = lsm.currentState.let { it == LifecycleState.WAKING || it == LifecycleState.ACTIVE || it == LifecycleState.IDLE }
        if (busy) {
            acquireWorkWakeLock()
            val label = backgroundWork.label()
            if (runtimeUp && label != agentForegroundLabel) {
                agentForegroundLabel = label
                try {
                    startService(Intent(this, AgentService::class.java).setAction(AgentService.ACTION_FOREGROUND).putExtra(AgentService.EXTRA_LABEL, label))
                } catch (e: Exception) {
                    Log.w(TAG, "agent foreground request refused: ${e.javaClass.simpleName}")
                }
            }
            // Re-check: the alarm hold ends by itself; the wake lock is renewed while work lasts.
            handler.postDelayed(workTick, WORK_TICK_MS)
        } else {
            releaseWorkWakeLock()
            if (agentForegroundLabel != null) {
                agentForegroundLabel = null
                if (runtimeUp) {
                    try {
                        startService(Intent(this, AgentService::class.java).setAction(AgentService.ACTION_BACKGROUND))
                    } catch (_: Exception) { /* :agent stopping anyway */ }
                }
            }
            if (workActive && !uiPresence.resumed && lsm.currentState == LifecycleState.ACTIVE) {
                Log.i(TAG, "background work done, nobody watching -> IDLE")
                lsm.transition(LifecycleState.IDLE)
            }
        }
        workActive = busy
    }

    private fun acquireWorkWakeLock() {
        val lock = wakeLock ?: (getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager)
            ?.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "PocketAgents:agent-work")
            ?.apply { setReferenceCounted(false) }
            ?.also { wakeLock = it }
            ?: return
        val wasHeld = lock.isHeld
        // A bounded acquire, renewed by the tick while work lasts: a lost release cannot hold the CPU for long.
        lock.acquire(BackgroundWork.WAKE_LOCK_TIMEOUT_MS)
        if (!wasHeld) Log.i(TAG, "WAKE_LOCK acquired")
    }

    private fun releaseWorkWakeLock() {
        val lock = wakeLock ?: return
        if (lock.isHeld) {
            lock.release()
            Log.i(TAG, "WAKE_LOCK released")
        }
    }

    private fun postAlert(id: Int, title: String, text: String) {
        val contentIntent = PendingIntent.getActivity(
            this,
            id,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = Notification.Builder(this, CHANNEL_ALERTS_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(contentIntent)
            .setAutoCancel(true)
            .setPriority(Notification.PRIORITY_HIGH)
            .build()
        notifySafely(id, notification)
    }

    /** Alert whose tap opens [com.pocketagents.browser.BrowserActivity] for the task. */
    private fun postBrowserAlert(id: Int, title: String, text: String, taskId: String, agentName: String, reason: String) {
        if (taskId.isBlank()) {
            postAlert(id, title, text)
            return
        }
        val intent = com.pocketagents.browser.BrowserActivity.intent(
            this, taskId, agentName = agentName.takeIf { it.isNotBlank() }, mode = "PAUSED", reason = reason.takeIf { it.isNotBlank() },
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val contentIntent = PendingIntent.getActivity(
            this, id, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = Notification.Builder(this, CHANNEL_ALERTS_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(contentIntent)
            .setAutoCancel(true)
            .setPriority(Notification.PRIORITY_HIGH)
            .build()
        notifySafely(id, notification)
    }

    private fun notifySafely(id: Int, notification: Notification) {
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(id, notification)
        } catch (e: SecurityException) {
            Log.w(TAG, "notification permission missing: ${e.message}")
        }
    }

    private fun auditBrowserEvent(taskId: String, action: String, url: String, detail: String) {
        val detailJson = JSONObject().apply {
            put("url", url)
            put("detail", detail)
            put("timestamp", System.currentTimeMillis())
        }
        // Write to audit_log via globalDb (if available)
        // For now, log to system log; in production this would write to the audit_log table
        Log.i(TAG, "AUDIT: task=$taskId action=$action detail=$detailJson")
    }

    /**
     * Forward a Settings request to `:browser`, binding the host on demand. When the
     * host cannot be reached in time the runtime still gets a reply (with `error`), so
     * Settings never waits forever on a silently dropped request.
     */
    private fun requestBrowserSettings(
        hostType: String,
        requestId: String,
        replyType: String,
        failure: (String) -> JSONObject,
        extra: JSONObject.() -> Unit = {},
    ) {
        val hostClient = browserHostClient
        val fail: (String) -> Unit = { code ->
            Log.w(TAG, "browser settings $hostType failed: $code")
            bridgeClient?.send("browser.settings.response", JSONObject()
                .put("id", requestId).put("type", replyType).put("payload", failure(code)))
        }
        if (hostClient == null) { fail("BROWSER_CLOSED"); return }
        val json = JSONObject().put("type", hostType).put("requestId", requestId).apply(extra).toString()
        // BrowserHostClient is main-thread only; bridge callbacks arrive on OkHttp threads.
        handler.post { hostClient.requestSettings(requestId, json, fail) }
    }

    companion object {
        private const val TAG = "SupervisorService"
        private const val SUPERVISOR_FOREGROUND_ID = 1001
        const val CHANNEL_ID = "pocketagents_supervisor"
        const val CHANNEL_ALERTS_ID = "pocketagents_alerts"
        /** R4: "Agent replied" and scheduled-run results. */
        const val CHANNEL_REPLIES_ID = "pocketagents_replies"
        /** How often running background work is re-checked (alarm hold expiry, wake-lock renewal). */
        private const val WORK_TICK_MS: Long = 60_000L
        /** R4: the UI process tells the supervisor where the owner is. */
        const val ACTION_UI_PRESENCE = "com.pocketagents.supervisor.UI_PRESENCE"
        const val EXTRA_UI_RESUMED = "extra_ui_resumed"
        const val EXTRA_UI_DESTINATION = "extra_ui_destination"
        const val EXTRA_UI_AGENT = "extra_ui_agent"
        const val EXTRA_UI_SESSION = "extra_ui_session"
        private const val ALERT_WATCHDOG_ID = 1100
        private const val ALERT_TAKEOVER_ID = 1102
        private const val ALERT_BROWSER_WAITING_ID = 1103
        const val WATCHDOG_TIMEOUT_MS: Long = 10L * 60 * 1000
        /** How long :agent stays warm after the queue empties before sleeping. */
        const val IDLE_GRACE_TIMEOUT_MS: Long = 3L * 60 * 1000

        const val ACTION_WAKE = "com.pocketagents.supervisor.WAKE"
        const val ACTION_RUNTIME_READY = "com.pocketagents.supervisor.RUNTIME_READY"
        const val ACTION_QUEUE_EMPTY = "com.pocketagents.supervisor.QUEUE_EMPTY"
        const val ACTION_APPROVAL_REQUESTED = "com.pocketagents.supervisor.APPROVAL_REQUESTED"
        const val ACTION_DECISION = "com.pocketagents.supervisor.DECISION"
        const val ACTION_SLEEP = "com.pocketagents.supervisor.SLEEP"
        const val ACTION_PAUSE = "com.pocketagents.supervisor.PAUSE"
        const val ACTION_RESUME = "com.pocketagents.supervisor.RESUME"
        const val ACTION_APPROVE = "com.pocketagents.supervisor.APPROVE"
        const val ACTION_REJECT = "com.pocketagents.supervisor.REJECT"

        const val EXTRA_APPROVAL_ID = "extra_approval_id"
        const val EXTRA_EVENT_ID = "extra_event_id"

        /** App-private file mirroring the lifecycle state, readable from other processes. */
        const val STATE_FILE = "supervisor_state"

        /** Latest lifecycle state within the supervisor process. */
        @Volatile
        var currentLifecycle: String = "ASLEEP"
            private set

        /** Intent extras: pair the supervisor with an externally supplied runtime token/port. */
        const val EXTRA_BRIDGE_TOKEN = "extra_bridge_token"
        const val EXTRA_BRIDGE_PORT = "extra_bridge_port"
    }
}
