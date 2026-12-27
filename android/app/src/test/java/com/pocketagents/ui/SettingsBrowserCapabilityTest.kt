package com.pocketagents.ui

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsBrowserCapabilityTest {

    private fun connected(timeoutMs: Long = SettingsViewModel.CAPABILITY_TIMEOUT_MS): Pair<SettingsViewModel, FakeTransport> {
        val transport = FakeTransport()
        val vm = SettingsViewModel.createForTest(transport)
        vm.capabilityTimeoutMs = timeoutMs
        vm.connect()
        return vm to transport
    }

    private fun awaitState(vm: SettingsViewModel, timeoutMs: Long = 3_000, predicate: (SettingsUiState) -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (!predicate(vm.uiState) && System.currentTimeMillis() < deadline) Thread.sleep(10)
    }

    @Test
    fun `ready queries WebView capabilities and shows checking`() {
        val (vm, transport) = connected()
        assertNotNull(transport.last("browser.settings.capabilities"))
        assertTrue(vm.uiState.browserCapabilityChecking)
        assertTrue(browserCapabilityCopy(vm.uiState).checking)
    }

    @Test
    fun `supported reply shows Spaces and the actual WebView version`() {
        val (vm, transport) = connected()
        transport.emit("browser.settings.capabilities", JSONObject().put("multiProfileSupport", "supported").put("webViewVersion", "131.0.6778.39"))
        assertEquals(BrowserProfileSupport.SUPPORTED, vm.uiState.browserMultiProfileSupport)
        assertFalse(vm.uiState.browserCapabilityChecking)
        assertEquals("131.0.6778.39", vm.uiState.browserWebViewVersion)
        assertEquals("Multi-profile supported", browserCapabilityCopy(vm.uiState).title)
        // A later spaces list (which knows nothing about WebView) must not reset support.
        transport.emit("browser.settings.spaces", JSONObject().put("spaces", JSONArray()))
        assertEquals(BrowserProfileSupport.SUPPORTED, vm.uiState.browserMultiProfileSupport)
    }

    @Test
    fun `unsupported reply explains with the installed WebView version`() {
        val (vm, transport) = connected()
        transport.emit("browser.settings.capabilities", JSONObject().put("multiProfileSupport", "unsupported").put("webViewVersion", "110.0.5481.154"))
        val copy = browserCapabilityCopy(vm.uiState)
        assertEquals(BrowserProfileSupport.UNSUPPORTED, vm.uiState.browserMultiProfileSupport)
        assertTrue(copy.body, copy.body.contains("110.0.5481.154"))
        assertFalse(copy.canRetry)
    }

    @Test
    fun `no reply times out into a failure with retry that re-queries`() {
        val (vm, transport) = connected(timeoutMs = 50)
        awaitState(vm) { !it.browserCapabilityChecking }
        assertFalse(vm.uiState.browserCapabilityChecking)
        assertEquals(SettingsViewModel.CAPABILITY_TIMEOUT_MESSAGE, vm.uiState.browserCapabilityError)
        assertTrue(browserCapabilityCopy(vm.uiState).canRetry)

        vm.capabilityTimeoutMs = 60_000
        val before = transport.sent.count { it.type == "browser.settings.capabilities" }
        vm.retryBrowserCapabilities()
        assertEquals(before + 1, transport.sent.count { it.type == "browser.settings.capabilities" })
        assertTrue(vm.uiState.browserCapabilityChecking)
        assertNull(vm.uiState.browserCapabilityError)
        transport.emit("browser.settings.capabilities", JSONObject().put("multiProfileSupport", "supported"))
        assertEquals(BrowserProfileSupport.SUPPORTED, vm.uiState.browserMultiProfileSupport)
    }

    @Test
    fun `host unavailable reply ends checking with a clear failure`() {
        val (vm, transport) = connected()
        transport.emit("browser.settings.capabilities", JSONObject().put("error", "BROWSER_HOST_UNAVAILABLE"))
        assertFalse(vm.uiState.browserCapabilityChecking)
        assertEquals(SettingsViewModel.CAPABILITY_TIMEOUT_MESSAGE, vm.uiState.browserCapabilityError)
        assertEquals(BrowserProfileSupport.UNKNOWN, vm.uiState.browserMultiProfileSupport)
    }

    @Test
    fun `disconnect stops checking without a raw disconnected error`() {
        val (vm, transport) = connected()
        transport.disconnect()
        assertFalse(vm.uiState.browserCapabilityChecking)
        assertNull(vm.uiState.error)
        assertEquals(SettingsViewModel.CAPABILITY_OFFLINE_MESSAGE, vm.uiState.browserCapabilityError)
        assertEquals("disconnected", vm.uiState.connectionStatus)
    }

    @Test
    fun `retry while offline reconnects and re-queries on ready`() {
        val (vm, transport) = connected()
        transport.disconnect()
        transport.sent.clear()
        vm.retryBrowserCapabilities()
        assertEquals("connected", vm.uiState.connectionStatus)
        assertNotNull(transport.last("browser.settings.capabilities"))
        assertTrue(vm.uiState.browserCapabilityChecking)
        assertNull(vm.uiState.browserCapabilityError)
    }
}
