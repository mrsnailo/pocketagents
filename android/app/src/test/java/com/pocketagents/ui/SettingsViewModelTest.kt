package com.pocketagents.ui

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.assertFalse
import org.json.JSONArray
import com.pocketagents.security.ProviderCredentialStore
import org.junit.Test

class SettingsViewModelTest {
    @Test
    fun `connect while connected preserves state and live callbacks`() {
        val transport = FakeTransport()
        val vm = SettingsViewModel.createForTest(transport)
        vm.connect()
        assertEquals("connected", vm.uiState.connectionStatus)
        vm.connect(userInitiated = true)
        assertEquals("connected", vm.uiState.connectionStatus)
        transport.disconnect()
        assertEquals("disconnected", vm.uiState.connectionStatus)
    }

    @Test
    fun `disconnect ignores late callbacks from disposed client`() {
        val transport = FakeTransport()
        val vm = SettingsViewModel.createForTest(transport)
        vm.connect()
        vm.disconnect()
        transport.ready()
        transport.emit("keys.status", JSONObject())
        transport.onError?.invoke(3000, "late error", false)
        assertEquals("disconnected", vm.uiState.connectionStatus)
        assertNull(vm.uiState.error)
    }

    @Test
    fun `clearing a provider model writes an empty override after a successful test`() {
        val transport = FakeTransport()
        val vm = SettingsViewModel.createForTest(transport)
        vm.connect()
        vm.testAndSaveProvider("nvidia", "test-key", null)
        transport.emit("keys.tested", JSONObject().put("provider", "nvidia").put("ok", true))
        val frame = transport.last("config.set")!!
        assertEquals("provider.nvidia.model", frame.payload.getString("key"))
        assertEquals(0, JSONObject(frame.payload.getString("value_json")).length())
    }
    @Test
    fun `model save acknowledgement refreshes canonical provider settings`() {
        val transport = FakeTransport()
        val vm = SettingsViewModel.createForTest(transport)
        vm.connect()
        transport.sent.clear()
        transport.emit("config.set", JSONObject().put("key", "provider.nvidia.model").put("revision", 2))
        assertEquals("keys.status", transport.sent.single().type)
    }


    private class Credentials(private val fail: Boolean = false) : ProviderCredentialStore {
        val keys = mutableMapOf<String, String>()
        override fun save(provider: String, key: String) { if (fail) error("storage unavailable"); keys[provider] = key }
        override fun loadAll(): Map<String, String> = keys.toMap()
    }

    @Test fun `key validation is key only and acknowledged secure storage completes save`() {
        val transport = FakeTransport()
        val store = Credentials()
        val vm = SettingsViewModel.createForTest(transport, store)
        vm.connect()
        vm.testAndSaveProvider("gemini", "fixture-key", "user-model-must-not-be-sent")
        val probe = transport.last("keys.test")!!.payload
        assertFalse(probe.has("model"))
        assertTrue(probe.getBoolean("save"))
        assertTrue(store.keys.isEmpty())
        transport.emit("keys.tested", JSONObject().put("provider", "gemini").put("ok", true).put("saved", true))
        assertEquals("fixture-key", store.keys["gemini"])
        assertEquals("gemini", vm.uiState.lastSavedProvider)
        assertEquals(1L, vm.uiState.providerSaveVersion)
        assertFalse(vm.uiState.isLoading)
    }

    @Test fun `failed validation never writes native storage and failed secure save never claims success`() {
        val transport = FakeTransport()
        val store = Credentials(fail = true)
        val vm = SettingsViewModel.createForTest(transport, store)
        vm.connect()
        vm.testAndSaveProvider("groq", "fixture-key")
        transport.emit("keys.tested", JSONObject().put("provider", "groq").put("ok", false).put("error", "Invalid key"))
        assertTrue(store.keys.isEmpty())
        assertEquals(0L, vm.uiState.providerSaveVersion)
        vm.testAndSaveProvider("groq", "fixture-key")
        transport.emit("keys.tested", JSONObject().put("provider", "groq").put("ok", true).put("saved", true))
        assertEquals(0L, vm.uiState.providerSaveVersion)
        assertTrue(vm.uiState.error!!.contains("secure storage failed"))
        assertFalse(vm.uiState.providers.first { it.provider == "groq" }.configured)
    }

    private val defaultOrder = listOf("opencode", "kilo", "gemini", "nvidia", "groq", "openrouter")
    private fun groupValue(revision: Long, proOrder: List<String> = defaultOrder): JSONObject {
        val groups = JSONObject().put("@fast", JSONObject().put("order", JSONArray(defaultOrder)))
            .put("@reasoning", JSONObject().put("order", JSONArray(proOrder)))
        val catalog = JSONArray()
        listOf("@fast", "@reasoning").forEach { id ->
            catalog.put(JSONObject().put("id", id).put("label", if (id == "@fast") "Fast" else "Pro")
                .put("candidates", JSONArray(defaultOrder.map { JSONObject().put("provider", it).put("model", "$it-model") })))
        }
        return JSONObject().put("key", "model_groups").put("revision", revision)
            .put("value", JSONObject().put("version", 1).put("groups", groups).toString())
            .put("catalog", JSONObject().put("groups", catalog))
    }

    @Test fun `group editor validates permutations and carries revision without optimistic success`() {
        val transport = FakeTransport()
        val vm = SettingsViewModel.createForTest(transport)
        vm.connect()
        transport.emit("config.value", groupValue(2))
        assertTrue(vm.uiState.groupsLoaded)
        transport.sent.clear()
        vm.saveModelGroupOrder("@fast", listOf("opencode", "opencode"))
        assertNull(transport.last("config.set"))
        val reversed = defaultOrder.reversed()
        vm.saveModelGroupOrder("@fast", reversed)
        val sent = transport.last("config.set")!!.payload
        assertEquals(2L, sent.getLong("expectedRevision"))
        assertTrue(vm.uiState.groupsSaving)
        assertEquals(defaultOrder, vm.uiState.modelGroups.first().candidates.map { it.provider })
        transport.emit("config.set", JSONObject().put("key", "model_groups").put("ok", false)
            .put("error", JSONObject().put("code", "CONFIG_REVISION_CONFLICT").put("message", "Changed elsewhere. Refresh and retry.")))
        assertFalse(vm.uiState.groupsSaving)
        assertTrue(vm.uiState.groupsError!!.contains("Changed elsewhere"))
        assertEquals("model_groups", transport.last("config.get")!!.payload.getString("key"))
        transport.emit("config.value", groupValue(3, reversed))
        vm.saveModelGroupOrder("@fast", reversed)
        val retry = transport.last("config.set")!!.payload
        assertEquals(3L, retry.getLong("expectedRevision"))
        val document = JSONObject(retry.getString("value_json"))
        assertEquals(reversed, (0 until 6).map { document.getJSONObject("groups").getJSONObject("@reasoning").getJSONArray("order").getString(it) })
    }

    @Test fun `null provider model fields remain null and unsupported providers cannot be probed`() {
        val transport = FakeTransport()
        val vm = SettingsViewModel.createForTest(transport)
        vm.connect()
        transport.emit("keys.status", JSONObject().put("providers", JSONArray().put(JSONObject()
            .put("provider", "gemini").put("configured", true).put("model", JSONObject.NULL))))
        assertNull(vm.uiState.providers.first { it.provider == "gemini" }.model)
        transport.sent.clear()
        vm.testAndSaveProvider("unknown", "fixture")
        assertNull(transport.last("keys.test"))
    }
}
