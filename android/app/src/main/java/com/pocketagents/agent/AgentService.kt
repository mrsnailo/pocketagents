package com.pocketagents.agent

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.Process
import android.util.Log
import java.io.File
import kotlin.concurrent.thread

/**
 * Service hosting the embedded Node runtime in the isolated :agent process.
 *
 * Process model (PRD §3.1 & architecture.md §1):
 * - Runs strictly in process ":agent".
 * - On demand: started when supervisor transitions ASLEEP -> WAKING.
 * - Sleep = stop the service and let the process die. Frees all memory (≤ 150 MB RSS)
 *   and guarantees a clean slate on next wake.
 * - R4: while an agent works with nobody watching (a scheduled run, a turn that outlives the
 *   app), the supervisor makes this a foreground service ([ACTION_FOREGROUND]) so Android does not
 *   reclaim `:agent` mid-run; [ACTION_BACKGROUND] ends that. The runtime itself is untouched.
 */
class AgentService : Service() {

    private var isRunning = false
    private var port: Int = 8788
    private var token: String = ""
    private var nodeProcess: java.lang.Process? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Log.i(TAG, "AgentService created in :agent process (PID: ${Process.myPid()})")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_FOREGROUND -> {
                if (isRunning) enterForeground(intent.getStringExtra(EXTRA_LABEL) ?: "An agent is working")
                else stopSelf(startId) // the runtime is not up here: nothing to protect
                return START_NOT_STICKY
            }
            ACTION_BACKGROUND -> {
                leaveForeground()
                if (!isRunning) stopSelf(startId)
                return START_NOT_STICKY
            }
        }
        port = intent?.getIntExtra(EXTRA_PORT, 8788) ?: 8788
        token = intent?.getStringExtra(EXTRA_TOKEN) ?: ""
        Log.i(TAG, "AgentService starting runtime host on port $port (PID: ${Process.myPid()})")
        writeRuntimeConfig()
        startRuntime()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        Log.i(TAG, "AgentService destroying — stopping runtime and terminating :agent process (PID: ${Process.myPid()})")
        stopRuntime()
        super.onDestroy()
        // PRD §3.1: sleep = stop the service and let the process die.
        Process.killProcess(Process.myPid())
    }

    /**
     * Persist the effective port/token so on-device tooling and acceptance scripts can
     * pair with the runtime without scraping logcat. App-private, never shared storage.
     */
    private fun writeRuntimeConfig() {
        try {
            val tokenFile = File(applicationContext.filesDir, "bridge_auth.json")
            tokenFile.writeText("""{"port":$port,"token":"$token"}""")
        } catch (e: Exception) {
            Log.w(TAG, "AGENT_RUNTIME_CONFIG write failed: ${e.message}")
        }
        Log.i(TAG, "AGENT_RUNTIME_CONFIG port=$port tokenConfigured=${token.isNotEmpty()}")
    }

    private fun startRuntime() {
        if (isRunning) return
        isRunning = true

        val mode = EmbeddedRuntime.launchMode(applicationInfo.nativeLibraryDir)
        Log.i(TAG, "Runtime launch mode: $mode")

        if (mode == EmbeddedRuntime.LaunchMode.EMBEDDED) {
            startEmbeddedNode()
        } else {
            Log.i(TAG, "Runtime host started in HOST_BRIDGE mode (PID: ${Process.myPid()})")
        }
    }

    private fun startEmbeddedNode() {
        val runtimeDir = File(applicationContext.filesDir, EmbeddedRuntime.RUNTIME_DIR)
        val dataDir = File(applicationContext.filesDir, EmbeddedRuntime.DATA_DIR).apply { mkdirs() }
        val stamp = try {
            val pInfo = packageManager.getPackageInfo(packageName, 0)
            "${pInfo.versionName}_${pInfo.versionCode}_${pInfo.lastUpdateTime}"
        } catch (e: Exception) {
            "unknown"
        }

        if (EmbeddedRuntime.needsAssetUnpack(runtimeDir, stamp)) {
            Log.i(TAG, "Unpacking runtime assets into ${runtimeDir.absolutePath} (version: $stamp)")
            unpackRuntimeAssets(runtimeDir)
            try {
                File(runtimeDir, EmbeddedRuntime.ASSET_STAMP).writeText(stamp)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to write asset stamp: ${e.message}")
            }
        }

        val launcher = EmbeddedRuntime.launcherPath(applicationInfo.nativeLibraryDir)
        val jsBundle = File(runtimeDir, "index.js")

        if (!launcher.canExecute()) {
            launcher.setExecutable(true, false)
        }

        Log.i(TAG, "Spawning embedded node: ${launcher.absolutePath} ${jsBundle.absolutePath}")
        try {
            val pb = ProcessBuilder(launcher.absolutePath, jsBundle.absolutePath)
            pb.directory(runtimeDir)
            pb.environment().apply {
                put("LD_LIBRARY_PATH", applicationInfo.nativeLibraryDir)
                putAll(
                    EmbeddedRuntime.environment(
                        port = port,
                        token = token,
                        runtimeDir = runtimeDir,
                        dataDir = dataDir,
                        homeDir = applicationContext.filesDir,
                        tmpDir = applicationContext.cacheDir,
                        nativeLibraryDir = applicationInfo.nativeLibraryDir,
                        device = "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}, Android ${android.os.Build.VERSION.RELEASE}",
                    )
                )
            }

            val process = pb.start()
            nodeProcess = process

            thread(name = "node-stdout") {
                try {
                    process.inputStream.bufferedReader().useLines { lines ->
                        lines.forEach { Log.i(TAG_NODE, it) }
                    }
                } catch (e: Exception) {
                    Log.d(TAG, "Node stdout closed: ${e.message}")
                }
            }

            thread(name = "node-stderr") {
                try {
                    process.errorStream.bufferedReader().useLines { lines ->
                        lines.forEach { Log.w(TAG_NODE, it) }
                    }
                } catch (e: Exception) {
                    Log.d(TAG, "Node stderr closed: ${e.message}")
                }
            }

            Log.i(TAG, "Embedded Node process started (PID: ${Process.myPid()})")
        } catch (e: Exception) {
            Log.e(TAG, "Failed to spawn embedded Node process: ${e.message}", e)
        }
    }

    private fun unpackRuntimeAssets(runtimeDir: File) {
        runtimeDir.mkdirs()
        try {
            assets.open("runtime/index.js").use { input ->
                File(runtimeDir, "index.js").outputStream().use { output ->
                    input.copyTo(output)
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to unpack runtime/index.js: ${e.message}")
        }

        for (sub in listOf("global", "project")) {
            val subDir = File(runtimeDir, "migrations/$sub").apply { mkdirs() }
            val files = assets.list("runtime/migrations/$sub") ?: continue
            for (f in files) {
                try {
                    assets.open("runtime/migrations/$sub/$f").use { input ->
                        File(subDir, f).outputStream().use { output ->
                            input.copyTo(output)
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Failed to unpack migration $sub/$f: ${e.message}")
                }
            }
        }
    }

    private var inForeground = false

    /** Foreground while the agent works unattended. A refusal (background start limits) is logged, not fatal. */
    private fun enterForeground(label: String) {
        val manager = getSystemService(NotificationManager::class.java)
        manager?.createNotificationChannel(
            NotificationChannel(WORK_CHANNEL_ID, "Background work", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Shown while an agent works in the background"
                setShowBadge(false)
            },
        )
        val open = PendingIntent.getActivity(
            this, WORK_NOTIFICATION_ID,
            Intent(this, com.pocketagents.MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = Notification.Builder(this, WORK_CHANNEL_ID)
            .setSmallIcon(com.pocketagents.R.drawable.ic_notification)
            .setContentTitle(label)
            .setContentText("Keeps running while the screen is off")
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(WORK_NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(WORK_NOTIFICATION_ID, notification)
            }
            if (!inForeground) Log.i(TAG, "AGENT_FOREGROUND on")
            inForeground = true
        } catch (e: Exception) {
            // ForegroundServiceStartNotAllowedException and friends: the wake lock still holds.
            Log.w(TAG, "AGENT_FOREGROUND refused: ${e.javaClass.simpleName}")
        }
    }

    private fun leaveForeground() {
        if (!inForeground) return
        stopForeground(STOP_FOREGROUND_REMOVE)
        inForeground = false
        Log.i(TAG, "AGENT_FOREGROUND off")
    }

    private fun stopRuntime() {
        if (!isRunning) return
        isRunning = false
        nodeProcess?.let {
            Log.i(TAG, "Stopping embedded Node process")
            it.destroyForcibly()
            nodeProcess = null
        }
        Log.i(TAG, "Runtime host stopped in :agent process")
    }

    companion object {
        private const val TAG = "AgentService"
        private const val TAG_NODE = "NodeRuntime"
        const val EXTRA_PORT = "com.pocketagents.agent.PORT"
        const val EXTRA_TOKEN = "com.pocketagents.agent.TOKEN"
        /** R4: become / stop being a foreground service while an agent works unattended. */
        const val ACTION_FOREGROUND = "com.pocketagents.agent.FOREGROUND"
        const val ACTION_BACKGROUND = "com.pocketagents.agent.BACKGROUND"
        const val EXTRA_LABEL = "com.pocketagents.agent.LABEL"
        const val WORK_CHANNEL_ID = "pocketagents_work"
        const val WORK_NOTIFICATION_ID = 1002
    }
}
