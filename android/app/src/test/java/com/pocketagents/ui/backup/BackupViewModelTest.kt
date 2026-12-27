package com.pocketagents.ui.backup

import com.pocketagents.ui.FakeTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class BackupViewModelTest {
    private fun setup(saved: MutableMap<String, String> = mutableMapOf()): Pair<BackupViewModel, FakeTransport> {
        val t = FakeTransport()
        val vm = BackupViewModel.createForTest(t) { p, k -> saved[p] = k }
        vm.connect()
        return vm to t
    }

    private val estimate = JSONObject("""{"ok":true,"bytes":{"agents":2000,"projects":3000000,"chats":500},"counts":{"agents":2,"projects":2},
        "projects":[{"id":"p1","name":"Default","type":"git_repo","files":1,"bytes":1000000},{"id":"p2","name":"Acme","type":"single_file","files":2,"bytes":2000000}],
        "agents":[{"id":"a1","name":"Scout","projectId":"p1"},{"id":"a2","name":"Writer","projectId":"p1"}]}""")

    @Test
    fun `connect asks for the estimate and the undo status`() {
        val (vm, t) = setup()
        assertEquals("connected", vm.state.value.connection)
        assertTrue(t.last("workspace.backup.estimate") != null)
        assertTrue(t.last("workspace.backup.status") != null)
        t.emit("workspace.backup.estimated", estimate)
        assertEquals(2, vm.state.value.estimate!!.projects.size)
        t.emit("workspace.backup.status", JSONObject().put("ok", true).put("undo", JSONObject().put("expiresAt", 1234L)))
        assertEquals(1234L, vm.state.value.undoUntil)
    }

    @Test
    fun `export sends the chosen sections, picks and keys only on the keys frame`() {
        val (vm, t) = setup()
        t.emit("workspace.backup.estimated", estimate)
        assertFalse("chats are off by default", vm.state.value.sections["chats"]!!)
        vm.setSection("chats", true)
        vm.togglePick("projects", "p2")
        vm.export(null, null)
        val plain = t.last("workspace.export")!!.payload
        assertTrue((0 until plain.getJSONArray("sections").length()).map { plain.getJSONArray("sections").getString(it) }.contains("chats"))
        assertEquals("p1", plain.getJSONArray("projectIds").getString(0))
        assertFalse(plain.has("passphrase"))
        assertFalse(plain.has("withKeys"))

        vm.setIncludeKeys(true)
        assertEquals("The passphrase needs at least 10 characters.", vm.checkExportPassphrase("short", "short"))
        assertEquals("The two passphrases are different.", vm.checkExportPassphrase("correct horse battery", "correct horse batterY"))
        assertNull(vm.checkExportPassphrase("correct horse battery", "correct horse battery"))
        vm.export(null, "correct horse battery")
        val keyed = t.last("workspace.export.keys")!!.payload
        assertEquals(true, keyed.getBoolean("withKeys"))
        assertEquals("correct horse battery", keyed.getString("passphrase"))
        assertFalse("passphrase never kept in state", vm.state.value.toString().contains("correct horse battery"))
    }

    @Test
    fun `picking cannot leave a section empty`() {
        val (vm, t) = setup()
        t.emit("workspace.backup.estimated", estimate)
        vm.togglePick("agents", "a1")
        vm.togglePick("agents", "a2")
        assertEquals(setOf("a2"), vm.state.value.pickedAgents)
        assertTrue(vm.state.value.message!!.contains("at least one"))
        vm.togglePick("agents", "a1")
        assertNull("all picked again means everything", vm.state.value.pickedAgents)
    }

    private fun preview(keys: Boolean) = JSONObject().put("ok", true).put("preview", JSONObject("""{"format":{"appVersion":"0.9.2","createdAt":"2026-11-12T10:00:00Z"},"totalBytes":1000,
        "sections":{"agents":{"count":2},"skills":{"count":1},"chats":{"count":3}},"keys":{"present":$keys,"count":4},
        "agents":[{"id":"a1","name":"Scout","clash":true}],"projects":[],"skills":[],"mcp":[],
        "warnings":[{"code":"SKILLS_DISABLED","message":"1 skill will arrive turned off."}]}"""))

    @Test
    fun `import preview, wrong passphrase keeps the preview, success stores keys in the Keystore`() {
        val saved = mutableMapOf<String, String>()
        val (vm, t) = setup(saved)
        // Simulate a picked file already copied to staging.
        vm.handleFrame("workspace.import.inspected", preview(true))
        val p = (vm.state.value.import as ImportPhase.Preview).preview
        assertEquals(listOf("agents" to 2, "skills" to 1, "chats" to 3), p.sections)
        assertEquals(1, p.clashes)
        assertTrue(p.keysPresent)

        val s0 = vm.state.value.copy(importStagingId = "11111111-2222-3333-4444-555555555555")
        val payload = BackupViewModel.buildApplyPayload(s0.copy(importOff = setOf("chats")), s0.importStagingId!!, "pw-1234567890", null)
        assertEquals(listOf("agents", "skills", "keys"), (0 until payload.getJSONArray("sections").length()).map { payload.getJSONArray("sections").getString(it) })
        val skip = BackupViewModel.buildApplyPayload(s0, s0.importStagingId!!, null, null)
        assertEquals(true, skip.getBoolean("skipKeys"))
        assertFalse(skip.has("passphrase"))

        // Wrong passphrase: the preview comes back with the error.
        vm.handleFrame("workspace.import.inspected", preview(true))
        val running = vm.state.value.copy(import = ImportPhase.Running, previewBeforeApply = vm.state.value.import as ImportPhase.Preview)
        val after = BackupReducer.reduce(running, "workspace.import.applied", JSONObject().put("ok", false).put("reason", "PASSPHRASE_MISMATCH").put("message", "Passphrase does not match."))
        assertTrue(after.import is ImportPhase.Preview)
        assertEquals("Passphrase does not match", after.passphraseError)

        val applied = JSONObject().put("ok", true)
            .put("summary", JSONObject("""{"mode":"merge","added":{"agents":2,"skills":1},"renamed":[{"kind":"agent","from":"Scout","to":"Scout (2)"}],
                "review":{"skills":[{"id":"s","name":"summarize"}],"mcp":[]},"pausedSchedules":1,"todo":["review_skills","git_sign_in"],"warnings":[]}"""))
            .put("keys", JSONObject().put("providers", JSONArray(listOf("openrouter"))).put("runtime", JSONArray(listOf("brave_api_key"))))
            .put("providerKeys", JSONObject().put("openrouter", "sk-secret"))
        vm.handleFrame("workspace.import.applied", applied)
        assertEquals(mapOf("openrouter" to "sk-secret"), saved)
        val done = (vm.state.value.import as ImportPhase.Done).summary
        assertEquals(listOf("review_skills", "paused_schedules", "git_sign_in"), done.todo.map { it.id })
        assertEquals(listOf("openrouter", "brave_api_key"), done.keysImported)
        assertFalse("key plaintext never enters UI state", vm.state.value.toString().contains("sk-secret"))
        assertEquals("2 agents, 1 skill", addedLine(done.added))
    }

    @Test
    fun `a rejected file fails with nothing changed`() {
        val (vm, _) = setup()
        vm.handleFrame("workspace.import.inspected", JSONObject().put("ok", false).put("reason", "GIT_ENTRY").put("message", "The backup has files under .git."))
        val f = vm.state.value.import as ImportPhase.Failed
        assertTrue(f.message.endsWith("Nothing was changed."))
    }

    @Test
    fun `app prefs keep only known names and values`() {
        val raw = JSONObject("""{"theme":{"json":"{\"accentId\":\"nope\"}"},"chat":{"json":"not json"},"memory":{"pinned":["n1",""]},
            "writingAssist":{"enabled":true,"bubble":"yes","hidden_packages":["com.bank.app","bad pkg; rm"],"seen_packages":["com.x"],"evil":1},"unknown":{"x":1}}""")
        val s = BackupAppPrefs.fromJson(raw)
        assertTrue(s.themeJson!!.isNotBlank())
        assertNull("invalid JSON dropped", s.chatJson)
        assertEquals(setOf("n1"), s.pinnedNotes)
        assertEquals(mapOf("enabled" to true, "hidden_packages" to setOf("com.bank.app")), s.assist)
        assertTrue(BackupAppPrefs.writingAssistOn(s))
        val out = BackupAppPrefs.toJson(s)
        assertFalse(out.toString().contains("seen_packages"))
    }

    @Test
    fun `strength hint`() {
        assertTrue(strength("abc").startsWith("Too short"))
        assertEquals("Strong.", strength("correct horse battery staple"))
    }
}
