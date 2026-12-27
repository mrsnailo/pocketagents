package com.pocketagents.ui.accounts

import com.pocketagents.security.GitCredentialNames
import com.pocketagents.security.GitCredentialStore
import com.pocketagents.ui.FakeTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class MemoryGitStore(initial: Map<String, String> = emptyMap(), var failWrites: Boolean = false, var failLoad: Boolean = false) : GitCredentialStore {
    val values = LinkedHashMap(initial)
    override fun save(name: String, value: String) {
        check(!failWrites) { "keystore down" }
        values[name] = value
    }
    override fun loadAll(): Map<String, String> {
        check(!failLoad) { "keystore down" }
        return LinkedHashMap(values)
    }
    override fun remove(name: String) {
        check(!failWrites) { "keystore down" }
        values.remove(name)
    }
}

class AccountsViewModelTest {
    private val blob = """{"v":1,"host":"github.com","kind":"pat","username":"octo","token":"github_pat_x","updatedAt":1}"""

    private fun accountsFrame(vararg accounts: JSONObject, clientId: Boolean = false) =
        JSONObject().put("accounts", JSONArray(accounts.toList())).put("githubClientIdConfigured", clientId)

    private fun github(status: String = "connected") = JSONObject()
        .put("host", "github.com").put("provider", "github").put("kind", "github_app").put("login", "octo")
        .put("displayName", "Octo Cat").put("email", "1+octo@users.noreply.github.com").put("verified", true)
        .put("status", status).put("isDefault", true)

    @Test
    fun `connect restores Keystore git credentials, attaches and lists`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport, MemoryGitStore(mapOf("git:github.com" to blob)))
        vm.connect()
        val restore = transport.last("secrets.set")!!
        assertEquals("git:github.com", restore.payload.getString("name"))
        assertEquals(blob, restore.payload.getString("value"))
        assertNotNull(transport.last("git.credentials.attach"))
        assertNotNull(transport.last("git.accounts.list"))
        assertEquals("connected", vm.state.value.connection)
    }

    @Test
    fun `restore read failure is surfaced, not hidden`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport, MemoryGitStore(failLoad = true))
        vm.connect()
        assertNull(transport.last("secrets.set"))
        assertTrue(vm.state.value.error!!.contains("secure storage"))
    }

    @Test
    fun `persist requests write the Keystore and acknowledge, failures report not ok`() {
        val transport = FakeTransport()
        val store = MemoryGitStore()
        AccountsViewModel.createForTest(transport, store).connect()
        transport.emit("git.credentials.persist", JSONObject().put("requestId", "r1").put("op", "save").put("name", "git:github.com").put("value", blob))
        assertEquals(blob, store.values["git:github.com"])
        val ack = transport.last("git.credentials.persisted")!!.payload
        assertEquals("r1", ack.getString("requestId"))
        assertTrue(ack.getBoolean("ok"))

        store.failWrites = true
        transport.emit("git.credentials.persist", JSONObject().put("requestId", "r2").put("op", "remove").put("name", "git:github.com"))
        val nack = transport.last("git.credentials.persisted")!!.payload
        assertEquals("r2", nack.getString("requestId"))
        assertFalse(nack.getBoolean("ok"))
        assertFalse("error must not echo secrets", nack.toString().contains("github_pat"))

        store.failWrites = false
        transport.emit("git.credentials.persist", JSONObject().put("requestId", "r3").put("op", "save").put("name", "provider:gemini").put("value", "x"))
        assertFalse(transport.last("git.credentials.persisted")!!.payload.getBoolean("ok"))
        assertFalse(store.values.containsKey("provider:gemini"))
    }

    @Test
    fun `device flow goes from code to connected`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport, clock = { 1_000L })
        vm.connect()
        vm.startGithubSignIn()
        assertNotNull(transport.last("git.github.deviceStart"))
        assertEquals(DevicePhase.STARTING, vm.state.value.device.phase)

        transport.emit("git.github.device", JSONObject().put("flowId", "f1").put("userCode", "ABCD-1234")
            .put("verificationUri", "https://github.com/login/device").put("expiresIn", 900).put("interval", 5))
        val waiting = vm.state.value.device
        assertEquals(DevicePhase.WAITING, waiting.phase)
        assertEquals("ABCD-1234", waiting.userCode)
        assertEquals(901_000L, waiting.expiresAtMillis)

        // Status from an older flow is ignored.
        transport.emit("git.github.deviceStatus", JSONObject().put("flowId", "old").put("status", "denied"))
        assertEquals(DevicePhase.WAITING, vm.state.value.device.phase)

        transport.emit("git.github.deviceStatus", JSONObject().put("flowId", "f1").put("status", "saving"))
        assertEquals(DevicePhase.SAVING, vm.state.value.device.phase)
        transport.emit("git.github.deviceStatus", JSONObject().put("flowId", "f1").put("status", "authorized").put("login", "octo"))
        assertEquals(DevicePhase.CONNECTED, vm.state.value.device.phase)
        assertEquals("octo", vm.state.value.device.login)

        transport.emit("git.accounts.updated", accountsFrame(github(), clientId = true))
        val account = vm.state.value.github!!
        assertEquals("@octo", account.handle)
        assertEquals("O", account.initial)
        assertEquals("Connected", account.statusWord)
    }

    @Test
    fun `missing client id switches the sheet to the token path`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport)
        vm.connect()
        vm.startGithubSignIn()
        transport.emit("git.github.deviceStatus", JSONObject().put("flowId", "").put("status", "error")
            .put("code", "GITHUB_CLIENT_ID_MISSING").put("error", "No GitHub App client id is configured."))
        assertEquals(DevicePhase.ERROR, vm.state.value.device.phase)
        assertTrue(vm.state.value.device.needsToken)
    }

    @Test
    fun `cancel sends deviceCancel and resets`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport)
        vm.connect()
        vm.startGithubSignIn()
        transport.emit("git.github.device", JSONObject().put("flowId", "f9").put("userCode", "X").put("verificationUri", "https://evil.example").put("expiresIn", 900))
        assertEquals("https://github.com/login/device", vm.state.value.device.verificationUri)
        vm.cancelGithubSignIn()
        assertEquals("f9", transport.last("git.github.deviceCancel")!!.payload.getString("flowId"))
        assertEquals(DevicePhase.IDLE, vm.state.value.device.phase)
    }

    @Test
    fun `invalid token shows the runtime error and keeps the form usable`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport)
        vm.connect()
        vm.addToken("github.com", null, "  github_pat_bad  ")
        val sent = transport.last("git.accounts.addToken")!!.payload
        assertEquals("github_pat_bad", sent.getString("token"))
        assertTrue(vm.state.value.token.submitting)
        transport.emit("git.accounts.added", JSONObject().put("requestId", sent.getString("requestId")).put("host", "github.com")
            .put("ok", false).put("code", "GITHUB_TOKEN_REJECTED").put("error", "GitHub rejected this token."))
        assertFalse(vm.state.value.token.submitting)
        assertEquals("GitHub rejected this token.", vm.state.value.token.error)

        // A reply for a different request is ignored.
        vm.addToken("gitlab.com", "me", "glpat-x", null, "https://gitlab.com/me/r.git")
        val second = transport.last("git.accounts.addToken")!!.payload
        assertEquals("me", second.getString("username"))
        assertEquals("https://gitlab.com/me/r.git", second.getString("testUrl"))
        transport.emit("git.accounts.added", JSONObject().put("requestId", "other").put("host", "x").put("ok", true))
        assertTrue(vm.state.value.token.submitting)
        transport.emit("git.accounts.added", JSONObject().put("requestId", second.getString("requestId")).put("host", "gitlab.com").put("ok", true).put("login", "me"))
        assertEquals("gitlab.com", vm.state.value.token.savedHost)
    }

    @Test
    fun `blank token is rejected locally`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport)
        vm.connect()
        vm.addToken(null, null, "   ")
        assertNull(transport.last("git.accounts.addToken"))
        assertEquals("Paste a token first", vm.state.value.token.error)
    }

    @Test
    fun `disconnect removes after the runtime confirms and reports failures`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport)
        vm.connect()
        transport.emit("git.accounts.updated", accountsFrame(github()))
        vm.disconnectAccount("github.com")
        assertEquals("github.com", transport.last("git.accounts.remove")!!.payload.getString("host"))
        assertTrue("github.com" in vm.state.value.removing)
        transport.emit("git.accounts.removed", JSONObject().put("host", "github.com").put("ok", false).put("error", "Secure storage failed"))
        assertEquals(1, vm.state.value.accounts.size)
        assertEquals("Secure storage failed", vm.state.value.error)
        vm.disconnectAccount("github.com")
        transport.emit("git.accounts.removed", JSONObject().put("host", "github.com").put("ok", true))
        assertTrue(vm.state.value.accounts.isEmpty())
        assertTrue(vm.state.value.removing.isEmpty())
    }

    @Test
    fun `client id is saved through config set and the list refreshes`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport)
        vm.connect()
        transport.sent.clear()
        vm.saveGithubClientId(" Iv23liAbc ")
        val set = transport.last("config.set")!!.payload
        assertEquals("git.github.client_id", set.getString("key"))
        assertEquals("\"Iv23liAbc\"", set.getString("value_json"))
        assertTrue(vm.state.value.clientIdSaving)
        vm.handleFrame("config.set", JSONObject().put("key", "git.github.client_id").put("ok", true))
        assertFalse(vm.state.value.clientIdSaving)
        assertNotNull(transport.last("git.accounts.list"))
    }

    @Test
    fun `runtime disconnect fails an in-progress sign-in`() {
        val transport = FakeTransport()
        val vm = AccountsViewModel.createForTest(transport)
        vm.connect()
        vm.startGithubSignIn()
        transport.disconnect()
        assertEquals("disconnected", vm.state.value.connection)
        assertEquals(DevicePhase.ERROR, vm.state.value.device.phase)
    }

    @Test
    fun `git credential names and envelope`() {
        assertEquals("github.com", GitCredentialNames.hostOf("git:github.com"))
        assertEquals("git.example.org:8443", GitCredentialNames.hostOf("git:git.example.org:8443"))
        assertNull(GitCredentialNames.hostOf("gemini_api_key"))
        assertNull(GitCredentialNames.hostOf("git:../etc"))
        assertNull(GitCredentialNames.hostOf("git:Host.COM"))
        assertEquals("git.example.org_8443", GitCredentialNames.fileStem("git.example.org:8443"))
        assertEquals("git.example.org:8443", GitCredentialNames.hostFromFileStem("git.example.org_8443"))
        val iv = ByteArray(GitCredentialNames.IV_BYTES) { 1 }
        val ct = ByteArray(40) { 2 }
        val (iv2, ct2) = GitCredentialNames.decode(GitCredentialNames.encode(iv, ct))
        assertTrue(iv.contentEquals(iv2) && ct.contentEquals(ct2))
    }
}
