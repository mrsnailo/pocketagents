package com.pocketagents.admin

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.LinkAddress
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.util.Log
import com.pocketagents.MainActivity
import com.pocketagents.R
import com.pocketagents.bridge.AdminGatewayServer
import com.pocketagents.bridge.OkHttpUpstreamFactory
import com.pocketagents.security.AndroidProviderCredentialStore
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.Inet4Address
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Settings › Remote access, supervisor side (C2: USB + same Wi-Fi network).
 *
 * Owns the Admin Gateway lifecycle in `:main`: off by default and after every supervisor
 * restart; the owner turns it on with a TTL and it switches itself off when the TTL ends.
 * While on, the USB listener (127.0.0.1, reached by `adb forward`) always runs. When the
 * owner allows Wi-Fi, a second listener binds the phone's current Wi-Fi IPv4 address
 * (never 0.0.0.0, never mobile data or VPN) and is advertised as `_pocketagents._tcp`.
 * If that Wi-Fi network goes away or its address changes, the Wi-Fi listener stops and
 * stays stopped until the owner turns Wi-Fi on again (USB keeps working).
 * Both listeners are TLS 1.3 with the Keystore certificate ([GatewayTls]).
 * The UI runs in another process, so it reads [STATE_FILE] / [DEVICES_FILE] and sends
 * intents ([ACTION_ENABLE] …) that SupervisorService routes to [handle].
 *
 * All state changes run on [io]; nothing here blocks the supervisor main thread.
 */
class RemoteAccessManager(
    private val context: Context,
    private val runtimeState: () -> String,
    private val runtimeReady: () -> Boolean,
    private val wakeRuntime: () -> Unit,
    private val bridgeEndpoint: () -> Pair<Int, String>?,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val io: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "remote-access").apply { isDaemon = true } }
    private val tokenStore by lazy { FileAdminTokenStore(File(context.filesDir, DEVICES_FILE), clock) }
    private val pairing by lazy { PairingManager(tokenStore, clock) }

    // Written on [io]; read from the gateway thread (remoteStatus) and the supervisor.
    @Volatile private var server: AdminGatewayServer? = null
    @Volatile private var tls: GatewayTls? = null
    private val prefs by lazy { context.getSharedPreferences(PREFS, Context.MODE_PRIVATE) }
    private val connectivity by lazy { context.getSystemService(ConnectivityManager::class.java) }
    private val nsd by lazy { context.getSystemService(NsdManager::class.java) }

    // Wi-Fi listener state (io thread).
    @Volatile private var wifiServer: AdminGatewayServer? = null
    @Volatile private var wifiAddress: LinkAddress? = null
    private var wifiNetwork: Network? = null
    private var wifiCallback: ConnectivityManager.NetworkCallback? = null
    private var wifiError: String? = null
    private var nsdListener: NsdManager.RegistrationListener? = null
    @Volatile private var advertisedName: String? = null
    @Volatile private var gateway: AdminGateway? = null
    private var gatewayExecutor: ScheduledExecutorService? = null
    @Volatile private var expiresAt = 0L
    private var ttlTask: ScheduledFuture<*>? = null
    private var lastError: String? = null
    private val pending = LinkedHashMap<String, Pair<ConfirmationRequest, (Boolean) -> Unit>>()
    private var publishTick: ScheduledFuture<*>? = null

    private val appVersion: String by lazy {
        try { context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "unknown" } catch (_: Exception) { "unknown" }
    }

    init { io.execute { publish() } }

    /** Routes a supervisor intent. Returns true when the action belonged to remote access. */
    fun handle(intent: Intent): Boolean {
        when (intent.action) {
            ACTION_ENABLE -> { val ttl = intent.getLongExtra(EXTRA_TTL_MS, DEFAULT_TTL_MS); io.execute { enable(ttl) } }
            ACTION_DISABLE -> io.execute { disable("owner") }
            ACTION_PAIR_START -> io.execute { startPairing() }
            ACTION_PAIR_CANCEL -> io.execute { pairing.cancelPairing(); publish() }
            ACTION_DECIDE -> {
                val id = intent.getStringExtra(EXTRA_REQUEST_ID).orEmpty()
                val allow = intent.getBooleanExtra(EXTRA_ALLOW, false)
                io.execute { decide(id, allow) }
            }
            ACTION_REVOKE -> {
                val id = intent.getStringExtra(EXTRA_DEVICE_ID).orEmpty()
                io.execute { revoke(id) }
            }
            ACTION_SET_WIFI -> {
                val allowed = intent.getBooleanExtra(EXTRA_ENABLED, false)
                io.execute { setWifiAllowed(allowed) }
            }
            else -> return false
        }
        return true
    }

    fun shutdown() {
        io.execute { disable("supervisor stopped") }
        io.shutdown()
    }

    // ------------------------------------------------------------------ actions (io thread)

    private fun enable(ttlMs: Long) {
        val ttl = ttlMs.coerceIn(MIN_TTL_MS, MAX_TTL_MS)
        expiresAt = clock() + ttl
        ttlTask?.cancel(false)
        ttlTask = io.schedule({ disable("ttl") }, ttl, TimeUnit.MILLISECONDS)
        if (server == null) startServer()
        publish()
    }

    private fun startServer() {
        lastError = null
        val policy = try {
            GatewayScopePolicy.parse(context.assets.open(GatewayScopePolicy.ASSET_PATH).bufferedReader().use { it.readText() })
        } catch (e: Exception) {
            // Fail closed: without the allowlist nothing may listen.
            lastError = "SCOPE_POLICY_MISSING"
            Log.e(TAG, "ADMIN_GATEWAY_POLICY_UNAVAILABLE ${e.javaClass.simpleName}")
            return
        }
        val identity = try {
            tls ?: GatewayTls.loadOrCreate().also { tls = it }
        } catch (e: Exception) {
            // Fail closed: no certificate, no listener.
            lastError = "TLS_UNAVAILABLE"
            Log.e(TAG, "ADMIN_GATEWAY_TLS_UNAVAILABLE ${e.javaClass.simpleName}")
            return
        }
        val executor = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "admin-gateway").apply { isDaemon = true } }
        val gw = AdminGateway(policy, tokenStore, pairing, host, OkHttpUpstreamFactory(bridgeEndpoint), executor, clock)
        lateinit var srv: AdminGatewayServer
        srv = AdminGatewayServer.loopback(PORT, gw, identity.sslContext()) {
            // Only this listener's failure counts; a stopped predecessor's late callback is ignored.
            io.execute { if (server === srv) { disable("listener failed"); lastError = "BIND_FAILED"; publish() } }
        }
        try {
            srv.start()
        } catch (e: Exception) {
            lastError = "BIND_FAILED"
            executor.shutdown()
            Log.e(TAG, "ADMIN_GATEWAY_START_FAILED ${e.javaClass.simpleName}")
            return
        }
        gateway = gw
        gatewayExecutor = executor
        server = srv
        Log.i(TAG, "ADMIN_GATEWAY_ON mode=usb bind=127.0.0.1 port=$PORT tls=1.3 ttlMs=${expiresAt - clock()}")
        if (wifiAllowed()) watchWifi()
    }

    // ------------------------------------------------------------------ Wi-Fi (io thread)

    private fun wifiAllowed(): Boolean = prefs.getBoolean(PREF_WIFI, false)

    private fun setWifiAllowed(allowed: Boolean) {
        prefs.edit().putBoolean(PREF_WIFI, allowed).apply()
        // Re-register so the current Wi-Fi network is reported again (callbacks only fire on changes).
        unwatchWifi()
        stopWifi(null)
        wifiError = null
        if (allowed && server != null) watchWifi()
        publish()
    }

    /** Tracks the current Wi-Fi network (not VPN, not mobile data) while the gateway is on. */
    private fun watchWifi() {
        if (wifiCallback != null) return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                io.execute { onWifiLink(network, linkProperties) }
            }
            override fun onLost(network: Network) {
                io.execute { if (network == wifiNetwork) { stopWifi("WIFI_LOST"); publish() } }
            }
        }
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            .build()
        try {
            connectivity.registerNetworkCallback(request, callback)
            wifiCallback = callback
        } catch (e: Exception) {
            wifiError = "WIFI_UNAVAILABLE"
            Log.w(TAG, "ADMIN_GATEWAY_WIFI_WATCH_FAILED ${e.javaClass.simpleName}")
        }
        publish()
    }

    private fun onWifiLink(network: Network, linkProperties: LinkProperties) {
        if (server == null || !wifiAllowed()) return
        val address = linkProperties.linkAddresses.firstOrNull { link ->
            val a = link.address
            a is Inet4Address && !a.isLoopbackAddress && !a.isLinkLocalAddress && !a.isAnyLocalAddress
        }
        val running = wifiServer
        if (running != null) {
            // Other Wi-Fi networks are ignored (losing ours arrives as onLost). Our network with
            // a new or missing address: stop and wait for the owner to turn Wi-Fi on again.
            if (network != wifiNetwork || address == wifiAddress) return
            stopWifi("WIFI_CHANGED")
            publish()
            return
        }
        if (wifiError != null || address == null) { publish(); return }
        startWifi(network, address)
        publish()
    }

    private fun startWifi(network: Network, link: LinkAddress) {
        val gw = gateway ?: return
        val identity = tls ?: return
        lateinit var srv: AdminGatewayServer
        srv = AdminGatewayServer.wifi(link.address as Inet4Address, link.prefixLength, PORT, gw, identity.sslContext()) {
            io.execute { if (wifiServer === srv) { stopWifi("BIND_FAILED"); publish() } }
        }
        try {
            srv.start()
        } catch (e: Exception) {
            wifiError = "BIND_FAILED"
            Log.e(TAG, "ADMIN_GATEWAY_WIFI_START_FAILED ${e.javaClass.simpleName}")
            return
        }
        wifiServer = srv
        wifiNetwork = network
        wifiAddress = link
        advertise(network, identity.fingerprint)
        Log.i(TAG, "ADMIN_GATEWAY_WIFI_ON bind=${link.address.hostAddress}/${link.prefixLength} port=$PORT")
    }

    /** Stops the Wi-Fi listener and advertisement; [reason] is shown until the owner re-enables Wi-Fi. */
    private fun stopWifi(reason: String?) {
        nsdListener?.let { listener -> try { nsd.unregisterService(listener) } catch (_: Exception) { } }
        nsdListener = null
        advertisedName = null
        wifiServer?.stopQuietly()
        if (wifiServer != null) Log.i(TAG, "ADMIN_GATEWAY_WIFI_OFF reason=${reason ?: "owner"}")
        wifiServer = null
        wifiAddress = null
        wifiNetwork = null
        if (reason != null) wifiError = reason
    }

    private fun unwatchWifi() {
        wifiCallback?.let { cb -> try { connectivity.unregisterNetworkCallback(cb) } catch (_: Exception) { } }
        wifiCallback = null
    }

    /** mDNS via the system NSD service (no multicast lock needed to advertise). TXT holds no secrets. */
    private fun advertise(network: Network, fingerprint: String) {
        val info = NsdServiceInfo().apply {
            serviceName = "PocketAgents ${Build.MODEL}".take(60)
            serviceType = SERVICE_TYPE
            port = PORT
            setAttribute("v", "1")
            setAttribute("fp", fingerprint.take(FP_PREFIX_CHARS))
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) this.network = network
        }
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(registered: NsdServiceInfo) { advertisedName = registered.serviceName; io.execute { publish() } }
            override fun onRegistrationFailed(failed: NsdServiceInfo, errorCode: Int) { Log.w(TAG, "ADMIN_GATEWAY_MDNS_FAILED code=$errorCode") }
            override fun onServiceUnregistered(service: NsdServiceInfo) {}
            override fun onUnregistrationFailed(service: NsdServiceInfo, errorCode: Int) {}
        }
        try {
            nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener)
            nsdListener = listener
        } catch (e: Exception) {
            Log.w(TAG, "ADMIN_GATEWAY_MDNS_FAILED ${e.javaClass.simpleName}")
        }
    }

    private fun disable(reason: String) {
        ttlTask?.cancel(false)
        ttlTask = null
        expiresAt = 0L
        pairing.cancelPairing()
        for ((_, entry) in pending) entry.second(false)
        pending.clear()
        unwatchWifi()
        stopWifi(null)
        wifiError = null
        gateway?.shutdown()
        server?.stopQuietly()
        gatewayExecutor?.shutdown()
        server = null
        gateway = null
        gatewayExecutor = null
        if (reason != "supervisor stopped") Log.i(TAG, "ADMIN_GATEWAY_OFF reason=$reason")
        publish()
    }

    private fun startPairing() {
        // "Pair a computer" turns remote access on (design §3.3).
        if (server == null) enable(DEFAULT_TTL_MS)
        if (server == null) return
        pairing.startPairing()
        publish()
        // Keep the countdown/expiry fresh on the phone while a code is shown.
        publishTick?.cancel(false)
        publishTick = io.scheduleWithFixedDelay({
            if (pairing.activeCode() == null) { publishTick?.cancel(false); publishTick = null }
            publish()
        }, 5, 5, TimeUnit.SECONDS)
    }

    private fun decide(id: String, allow: Boolean) {
        val entry = pending.remove(id) ?: return
        entry.second(allow)
        cancelNotification(confirmNotificationId(id))
        publish()
    }

    private fun revoke(deviceId: String) {
        val gw = gateway
        if (gw != null) gw.revokeDevice(deviceId) else tokenStore.revoke(deviceId)
        publish()
    }

    // ------------------------------------------------------------------ gateway host

    private val host = object : GatewayHost {
        override val appVersion: String get() = this@RemoteAccessManager.appVersion
        override val certFingerprint: String get() = tls?.fingerprint.orEmpty()
        override fun remoteStatus(): JSONObject = JSONObject()
            .put("enabled", server != null)
            .put("mode", if (wifiServer != null) "usb+wifi" else "usb")
            .put("bind", JSONArray(listOfNotNull("127.0.0.1", wifiAddress?.address?.hostAddress)))
            .put("port", PORT)
            .put("expiresAt", expiresAt)
        override fun runtimeState(): String = this@RemoteAccessManager.runtimeState()
        override fun runtimeReady(): Boolean = this@RemoteAccessManager.runtimeReady()
        override fun wakeRuntime() = this@RemoteAccessManager.wakeRuntime()

        override fun requestConfirmation(request: ConfirmationRequest, onDecision: (Boolean) -> Unit) {
            io.execute {
                if (server == null) { onDecision(false); return@execute }
                pending[request.id] = request to onDecision
                postConfirmation(request)
                publish()
                // Gateway times out after 2 min; drop the stale prompt with it.
                io.schedule({ if (pending.remove(request.id) != null) { cancelNotification(confirmNotificationId(request.id)); publish() } },
                    125, TimeUnit.SECONDS)
            }
        }

        override fun saveProviderKey(provider: String, key: String) = AndroidProviderCredentialStore(context).save(provider, key)
        override fun removeProviderKey(provider: String) = AndroidProviderCredentialStore(context).remove(provider)
        override fun sessionsChanged() { io.execute { publish() } }
    }

    // ------------------------------------------------------------------ state + notifications

    private fun publish() {
        val code = pairing.activeCode()
        val connected = gateway?.connectedDeviceNames().orEmpty()
        val state = JSONObject()
            .put("enabled", server != null)
            .put("mode", if (wifiServer != null) "usb+wifi" else "usb")
            .put("bind", "127.0.0.1")
            .put("port", PORT)
            .put("fingerprint", tls?.fingerprint ?: JSONObject.NULL)
            .put("wifi", JSONObject()
                .put("allowed", wifiAllowed())
                .put("listening", wifiServer != null)
                .put("address", wifiAddress?.address?.hostAddress ?: JSONObject.NULL)
                .put("serviceName", advertisedName ?: JSONObject.NULL)
                .put("error", wifiError ?: JSONObject.NULL))
            .put("expiresAt", expiresAt)
            .put("error", lastError ?: JSONObject.NULL)
            .put("pairing", code?.let { JSONObject().put("code", it.code).put("expiresAt", it.expiresAt) } ?: JSONObject.NULL)
            .put("lockedUntil", pairing.lockedUntil())
            .put("connected", JSONArray(connected))
            .put("pending", JSONArray(pending.values.map { (r, _) ->
                JSONObject().put("id", r.id).put("kind", r.kind.wire).put("deviceName", r.deviceName).put("detail", r.detail)
                    .put("scopes", JSONArray(r.scopes.map { it.wire }.sorted()))
            }))
            .put("updatedAt", clock())
        try {
            val file = File(context.filesDir, STATE_FILE)
            val temp = File(context.filesDir, "$STATE_FILE.tmp")
            temp.writeText(state.toString())
            temp.renameTo(file)
        } catch (e: Exception) {
            Log.w(TAG, "remote access state publish failed: ${e.javaClass.simpleName}")
        }
        updateOngoingNotification(connected)
    }

    private fun updateOngoingNotification(connected: List<String>) {
        if (server == null) { cancelNotification(ONGOING_NOTIFICATION_ID); return }
        val until = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(expiresAt))
        val who = when (connected.size) { 0 -> "no computer connected"; 1 -> "${connected[0]} connected"; else -> "${connected.size} computers connected" }
        val off = PendingIntent.getService(context, 4200, serviceIntent(ACTION_DISABLE), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(if (wifiServer != null) "Remote access on · USB + Wi-Fi" else "Remote access on · USB")
            .setContentText("$who · until $until")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openRemoteAccess(4201))
            .addAction(Notification.Action.Builder(null, "Turn off", off).build())
            .build()
        notify(ONGOING_NOTIFICATION_ID, notification)
    }

    private fun postConfirmation(request: ConfirmationRequest) {
        val id = confirmNotificationId(request.id)
        fun decision(allow: Boolean) = PendingIntent.getService(
            context, id * 2 + if (allow) 1 else 0,
            serviceIntent(ACTION_DECIDE).putExtra(EXTRA_REQUEST_ID, request.id).putExtra(EXTRA_ALLOW, allow),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val title = when (request.kind) {
            ConfirmationRequest.Kind.PAIR -> "Pair ${request.deviceName}?"
            else -> "${request.deviceName} wants to change a key"
        }
        val text = if (request.kind == ConfirmationRequest.Kind.PAIR)
            "${request.detail} Scopes: ${request.scopes.joinToString(", ") { it.wire }}" else request.detail
        val notification = Notification.Builder(context, ALERTS_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setAutoCancel(true)
            .setContentIntent(openRemoteAccess(id))
            // A locked phone must be unlocked before an Allow from the shade counts.
            .addAction(Notification.Action.Builder(null, "Allow", decision(true)).setAuthenticationRequired(true).build())
            .addAction(Notification.Action.Builder(null, "Deny", decision(false)).build())
            .build()
        notify(id, notification)
    }

    private fun openRemoteAccess(requestCode: Int): PendingIntent = PendingIntent.getActivity(
        context, requestCode,
        // The app shows the confirmation dialog on whatever screen is open.
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun serviceIntent(action: String): Intent =
        Intent(action).setClassName(context, "com.pocketagents.supervisor.SupervisorService")

    private fun notify(id: Int, notification: Notification) {
        try { (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(id, notification) } catch (_: SecurityException) { }
    }

    private fun cancelNotification(id: Int) {
        (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(id)
    }

    private fun confirmNotificationId(requestId: String): Int = 4300 + (requestId.hashCode() and 0x3ff)

    companion object {
        private const val TAG = "RemoteAccess"
        const val PORT = AdminGatewayServer.DEFAULT_PORT
        const val STATE_FILE = "remote_access.json"
        const val DEVICES_FILE = "admin-devices.json"
        const val DEFAULT_TTL_MS = 60L * 60 * 1000
        private const val MIN_TTL_MS = 60L * 1000
        private const val MAX_TTL_MS = 8L * 60 * 60 * 1000
        private const val ONGOING_NOTIFICATION_ID = 4100
        // Channels are created by SupervisorService.
        private const val CHANNEL_ID = "pocketagents_supervisor"
        private const val ALERTS_CHANNEL_ID = "pocketagents_alerts"

        const val ACTION_ENABLE = "com.pocketagents.remote.ENABLE"
        const val ACTION_DISABLE = "com.pocketagents.remote.DISABLE"
        const val ACTION_PAIR_START = "com.pocketagents.remote.PAIR_START"
        const val ACTION_PAIR_CANCEL = "com.pocketagents.remote.PAIR_CANCEL"
        const val ACTION_DECIDE = "com.pocketagents.remote.DECIDE"
        const val ACTION_REVOKE = "com.pocketagents.remote.REVOKE"
        const val ACTION_SET_WIFI = "com.pocketagents.remote.SET_WIFI"
        const val EXTRA_ENABLED = "extra_enabled"
        const val SERVICE_TYPE = "_pocketagents._tcp"
        const val FP_PREFIX_CHARS = 16
        private const val PREFS = "remote_access"
        private const val PREF_WIFI = "wifi_allowed"
        const val EXTRA_TTL_MS = "extra_ttl_ms"
        const val EXTRA_REQUEST_ID = "extra_request_id"
        const val EXTRA_ALLOW = "extra_allow"
        const val EXTRA_DEVICE_ID = "extra_device_id"
    }
}
