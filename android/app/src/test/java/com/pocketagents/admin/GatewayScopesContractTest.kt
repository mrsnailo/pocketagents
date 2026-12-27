package com.pocketagents.admin

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** The phone enforces exactly the shared allowlist the CLI and runtime test read. */
class GatewayScopesContractTest {
    private val sharedFile = listOf("../../shared/protocol/gateway-scopes.json", "../shared/protocol/gateway-scopes.json")
        .map(::File).first { it.isFile }
    private val policy = GatewayScopePolicy.parse(sharedFile.readText())
    private val raw = JSONObject(sharedFile.readText())

    private fun Set<GatewayScope>.decide(type: String, payload: JSONObject = JSONObject()) = policy.inbound(type, payload, this)

    @Test
    fun `every listed inbound frame needs exactly its scope`() {
        val inbound = raw.getJSONObject("inbound")
        val restricted = raw.getJSONObject("allowedPayloadValues")
        for (type in inbound.keys()) {
            val scope = GatewayScope.fromWire(inbound.getString(type))!!
            // A payload that satisfies any value restriction (first allowed value, `*` filled in).
            val payload = JSONObject()
            restricted.optJSONObject(type)?.let { fields ->
                for (field in fields.keys()) if (!field.startsWith("?")) payload.put(field, fields.getJSONArray(field).getString(0).replace("*", "x"))
            }
            assertEquals(type, GatewayScopePolicy.Inbound.Forward, setOf(scope).decide(type, payload))
            val others = GatewayScope.ALL - scope
            assertTrue(type, others.decide(type, payload) is GatewayScopePolicy.Inbound.Forbidden)
        }
    }

    @Test
    fun `unknown and supervisor-internal frames are never forwarded`() {
        for (type in listOf("hello", "secrets.set.raw", "mcp.token", "git.accounts.addToken", "git.credentials.persisted", "browser.action",
            "browser.result", "toolhost.exec", "tool_call", "schedule.dispatch_due", "approval.expire", "mcp.call_tool", "made.up")) {
            val decision = GatewayScope.ALL.decide(type)
            assertTrue(type, decision is GatewayScopePolicy.Inbound.Forbidden)
        }
    }

    @Test
    fun `secrets are gateway-only and need admin secrets`() {
        assertEquals(GatewayScopePolicy.Inbound.GatewayHandled("secrets.set"), setOf(GatewayScope.ADMIN_SECRETS).decide("secrets.set"))
        assertTrue((GatewayScope.ALL - GatewayScope.ADMIN_SECRETS).decide("secrets.set") is GatewayScopePolicy.Inbound.Forbidden)
        assertFalse("secrets.set" in policy.inboundTypes())
        // keys.test may test a stored key but cannot carry or save one.
        assertEquals(GatewayScopePolicy.Inbound.Forward, setOf(GatewayScope.ADMIN_CONFIG).decide("keys.test", JSONObject().put("provider", "groq")))
        assertTrue(GatewayScope.ALL.decide("keys.test", JSONObject().put("provider", "groq").put("apiKey", "k")) is GatewayScopePolicy.Inbound.Forbidden)
        assertTrue(GatewayScope.ALL.decide("keys.test", JSONObject().put("provider", "groq").put("save", true)) is GatewayScopePolicy.Inbound.Forbidden)
    }

    @Test
    fun `schedules from a computer cannot carry pre-authorization`() {
        val admin = setOf(GatewayScope.ADMIN_CONFIG)
        val schedule = JSONObject().put("id", "s").put("agentId", "a").put("cronExpr", "0 9 * * *")
        assertEquals(GatewayScopePolicy.Inbound.Forward, admin.decide("schedule.update", JSONObject().put("schedule", schedule)))
        assertEquals(GatewayScopePolicy.Inbound.Forward, admin.decide("schedule.update", JSONObject().put("action", "pause").put("id", "s")))
        assertTrue(admin.decide("schedule.update", JSONObject().put("action", "delete").put("preauthJson", "{}")) is GatewayScopePolicy.Inbound.Forbidden)
        assertTrue(admin.decide("schedule.update", JSONObject().put("schedule", JSONObject(schedule.toString()).put("preauthJson", "{\"tools\":[\"*\"]}"))) is GatewayScopePolicy.Inbound.Forbidden)
        // Wake policy: only the two that never pre-approve; absent is fine.
        for (policyName in listOf("wake_and_ask", "auto_reject")) {
            assertEquals(GatewayScopePolicy.Inbound.Forward, admin.decide("schedule.update", JSONObject().put("schedule", JSONObject(schedule.toString()).put("wakePolicy", policyName))))
        }
        assertEquals(GatewayScopePolicy.Inbound.Forbidden(null, "VALUE_NOT_ALLOWED"),
            admin.decide("schedule.update", JSONObject().put("schedule", JSONObject(schedule.toString()).put("wakePolicy", "scoped_preauth"))))
        assertEquals(GatewayScopePolicy.Inbound.Forbidden(null, "VALUE_NOT_ALLOWED"),
            admin.decide("schedule.update", JSONObject().put("action", "update").put("id", "s").put("wakePolicy", "scoped_preauth")))
    }

    @Test
    fun `config writes are limited to the keys Settings writes and stamped with the device`() {
        val admin = setOf(GatewayScope.ADMIN_CONFIG)
        for (key in listOf("model_groups", "browser.http_hosts", "tool.web_search.enabled")) {
            assertEquals(key, GatewayScopePolicy.Inbound.Forward, admin.decide("config.set", JSONObject().put("key", key).put("value_json", "[]")))
        }
        for (key in listOf("git.github.client_id", "mcp.seed.v1", "tool.a.b.enabled", "provider.kilo.model", "")) {
            val decision = admin.decide("config.set", JSONObject().put("key", key))
            assertEquals(key, GatewayScopePolicy.Inbound.Forbidden(null, "VALUE_NOT_ALLOWED"), decision)
        }
        assertTrue(admin.decide("config.set", JSONObject()) is GatewayScopePolicy.Inbound.Forbidden)
        assertTrue(GatewayScope.ALL.decide("config.rollback") is GatewayScopePolicy.Inbound.Forbidden)
        assertEquals("changed_by", policy.actorField("config.set"))
    }

    @Test
    fun `computers cannot set an MCP server command`() {
        val admin = setOf(GatewayScope.ADMIN_CONFIG)
        assertEquals(GatewayScopePolicy.Inbound.Forward, admin.decide("mcp.upsert", JSONObject().put("name", "x").put("url", "https://x")))
        for (field in listOf("command", "args", "envJson")) {
            assertTrue(field, GatewayScope.ALL.decide("mcp.upsert", JSONObject().put("name", "x").put(field, "sh")) is GatewayScopePolicy.Inbound.Forbidden)
        }
    }

    @Test
    fun `outbound filtering hides chat from read devices and secrets from everyone`() {
        val read = setOf(GatewayScope.READ)
        assertTrue(policy.outboundAllowed("agents.list", read))
        assertFalse(policy.outboundAllowed("chat.delta", read))
        assertTrue(policy.outboundAllowed("chat.delta", setOf(GatewayScope.CHAT)))
        for (type in listOf("git.credentials.persist", "secrets.set", "browser.action", "browser.task", "toolhost.output", "browser.settings.cookies.request")) {
            assertFalse(type, policy.outboundAllowed(type, GatewayScope.ALL))
        }
    }

    @Test
    fun `bundled asset is copied from the shared file`() {
        // The APK copy is produced by bundleRuntimeAssets; when present it must match.
        val asset = File("src/main/assets/${GatewayScopePolicy.ASSET_PATH}")
        if (asset.isFile) assertEquals(sharedFile.readText(), asset.readText())
    }

    @Test
    fun `workspace backups need admin secrets for keys and never send key frames to a device`() {
        val admin = setOf(GatewayScope.ADMIN_CONFIG)
        val secrets = setOf(GatewayScope.ADMIN_SECRETS)
        assertEquals(GatewayScopePolicy.Inbound.Forward, admin.decide("workspace.export", JSONObject().put("sections", org.json.JSONArray(listOf("agents")))))
        assertTrue(admin.decide("workspace.export", JSONObject().put("withKeys", true)) is GatewayScopePolicy.Inbound.Forbidden)
        assertTrue(GatewayScope.ALL.decide("workspace.export", JSONObject().put("passphrase", "x")) is GatewayScopePolicy.Inbound.Forbidden)
        assertTrue(admin.decide("workspace.export.keys", JSONObject().put("withKeys", true)) is GatewayScopePolicy.Inbound.Forbidden)
        assertEquals(GatewayScopePolicy.Inbound.Forward, secrets.decide("workspace.export.keys", JSONObject().put("withKeys", true).put("passphrase", "x")))
        assertTrue(GatewayScope.ALL.decide("workspace.import.apply", JSONObject().put("passphrase", "x")) is GatewayScopePolicy.Inbound.Forbidden)
        assertEquals(GatewayScopePolicy.Inbound.Forward, secrets.decide("workspace.import.apply.keys", JSONObject().put("passphrase", "x")))
        assertTrue(GatewayScope.ALL.decide("workspace.import.apply.keys", JSONObject().put("currentAppPrefs", JSONObject())) is GatewayScopePolicy.Inbound.Forbidden)
        for (type in listOf("workspace.import.providerKeys", "workspace.import.appPrefs")) {
            assertFalse(type, policy.outboundAllowed(type, GatewayScope.ALL))
        }
    }
}
