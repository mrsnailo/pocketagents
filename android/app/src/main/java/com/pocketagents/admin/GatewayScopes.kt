package com.pocketagents.admin

import org.json.JSONObject

/** PRD scopes a paired computer can hold (docs/pa-cli-design.md §3.4). */
enum class GatewayScope(val wire: String) {
    READ("read"),
    CHAT("chat"),
    ADMIN_CONFIG("admin:config"),
    ADMIN_SECRETS("admin:secrets");

    companion object {
        fun fromWire(value: String): GatewayScope? = entries.firstOrNull { it.wire == value }
        val ALL: Set<GatewayScope> = entries.toSet()

        /** Parses a scope list, dropping unknown values. */
        fun parseAll(values: Iterable<String>): Set<GatewayScope> = values.mapNotNull(::fromWire).toSet()
    }
}

/**
 * Per-frame allowlist for the Admin Gateway. Built only from
 * `shared/protocol/gateway-scopes.json` (bundled as an APK asset), the same file the
 * `pa` CLI and the runtime contract test read, so the three can never drift silently.
 *
 * Fail-closed: a type that is not listed is forbidden inbound and dropped outbound.
 */
class GatewayScopePolicy private constructor(
    private val gatewayOnly: Map<String, GatewayScope>,
    private val inbound: Map<String, GatewayScope>,
    private val outbound: Map<String, GatewayScope>,
    private val forbiddenPayloadFields: Map<String, Set<String>>,
    private val allowedPayloadValues: Map<String, Map<String, List<String>>>,
    private val actorFields: Map<String, String>,
) {
    sealed class Inbound {
        /** Allowed: forward to the loopback runtime bridge unchanged. */
        data object Forward : Inbound()

        /** Allowed: answered inside the supervisor, never forwarded. */
        data class GatewayHandled(val type: String) : Inbound()

        /** Rejected with `error.forbidden`; never forwarded. */
        data class Forbidden(val requiredScope: GatewayScope?, val reason: String) : Inbound()
    }

    fun inbound(type: String, payload: JSONObject?, granted: Set<GatewayScope>): Inbound {
        gatewayOnly[type]?.let { scope ->
            return if (scope in granted) Inbound.GatewayHandled(type) else Inbound.Forbidden(scope, "MISSING_SCOPE")
        }
        val scope = inbound[type] ?: return Inbound.Forbidden(null, "UNKNOWN_FRAME")
        if (scope !in granted) return Inbound.Forbidden(scope, "MISSING_SCOPE")
        val banned = forbiddenPayloadFields[type].orEmpty()
        if (payload != null && banned.any { hasPath(payload, it) }) {
            // Keys go through the write-only, phone-confirmed secrets.set path instead.
            return if (type == "keys.test") Inbound.Forbidden(GatewayScope.ADMIN_SECRETS, "USE_SECRETS_SET")
            else Inbound.Forbidden(null, "FORBIDDEN_FIELD")
        }
        for ((spec, patterns) in allowedPayloadValues[type].orEmpty()) {
            val optional = spec.startsWith("?")
            val raw = payload?.let { valueAt(it, spec.removePrefix("?")) }
            if (raw == null && optional) continue
            val value = raw as? String
            if (value == null || patterns.none { matches(it, value) }) return Inbound.Forbidden(null, "VALUE_NOT_ALLOWED")
        }
        return Inbound.Forward
    }

    /** Payload field the gateway stamps with the device actor before forwarding, if any. */
    fun actorField(type: String): String? = actorFields[type]

    private fun hasPath(payload: JSONObject, path: String): Boolean {
        val parts = path.split('.')
        var node: JSONObject = payload
        for (part in parts.dropLast(1)) node = node.optJSONObject(part) ?: return false
        return node.has(parts.last())
    }

    /** Value at a dotted path, or null when any step is missing (JSON null counts as missing). */
    private fun valueAt(payload: JSONObject, path: String): Any? {
        val parts = path.split('.')
        var node: JSONObject = payload
        for (part in parts.dropLast(1)) node = node.optJSONObject(part) ?: return null
        return node.opt(parts.last())?.takeIf { it != JSONObject.NULL }
    }

    /** `*` matches exactly one dot-free segment. */
    private fun matches(pattern: String, value: String): Boolean {
        val regex = pattern.split('*').joinToString("[^.]+") { Regex.escape(it) }
        return Regex(regex).matches(value)
    }

    fun outboundAllowed(type: String, granted: Set<GatewayScope>): Boolean = outbound[type]?.let { it in granted } ?: false

    fun inboundTypes(): Set<String> = inbound.keys
    fun outboundTypes(): Set<String> = outbound.keys
    fun gatewayOnlyTypes(): Set<String> = gatewayOnly.keys

    companion object {
        /** Asset path inside the APK; copied from shared/protocol by the bundleRuntimeAssets task. */
        const val ASSET_PATH = "runtime/gateway-scopes.json"

        fun parse(json: String): GatewayScopePolicy {
            val root = JSONObject(json)
            require(root.optInt("version") == 1) { "UNSUPPORTED_SCOPE_FILE" }
            fun table(key: String): Map<String, GatewayScope> {
                val obj = root.getJSONObject(key)
                return obj.keys().asSequence().associateWith { type ->
                    GatewayScope.fromWire(obj.getString(type)) ?: throw IllegalArgumentException("UNKNOWN_SCOPE:$type")
                }
            }
            val banned = root.optJSONObject("forbiddenPayloadFields")?.let { obj ->
                obj.keys().asSequence().associateWith { type ->
                    val arr = obj.getJSONArray(type)
                    (0 until arr.length()).map { arr.getString(it) }.toSet()
                }
            }.orEmpty()
            val allowed = root.optJSONObject("allowedPayloadValues")?.let { obj ->
                obj.keys().asSequence().filter { !it.startsWith("$") }.associateWith { type ->
                    val fields = obj.getJSONObject(type)
                    fields.keys().asSequence().associateWith { field ->
                        val arr = fields.getJSONArray(field)
                        (0 until arr.length()).map { arr.getString(it) }
                    }
                }
            }.orEmpty()
            val actors = root.optJSONObject("actorFields")?.let { obj ->
                obj.keys().asSequence().filter { !it.startsWith("$") }.associateWith { obj.getString(it) }
            }.orEmpty()
            val gatewayOnly = table("gatewayOnly")
            val inbound = table("inbound")
            require(gatewayOnly.keys.none { it in inbound }) { "GATEWAY_ONLY_FRAME_FORWARDABLE" }
            return GatewayScopePolicy(gatewayOnly, inbound, table("outbound"), banned, allowed, actors)
        }
    }
}
