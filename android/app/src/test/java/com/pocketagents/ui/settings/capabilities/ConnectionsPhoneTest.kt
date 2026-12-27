package com.pocketagents.ui.settings.capabilities

import com.pocketagents.connections.CalendarPrefs
import com.pocketagents.ui.FakeTransport
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectionsPhoneTest {
    private fun connected(): Pair<CapabilitiesViewModel, FakeTransport> {
        val t = FakeTransport()
        val vm = CapabilitiesViewModel.createForTest(t)
        vm.connect()
        return vm to t
    }

    @Test
    fun `row texts follow the prototype`() {
        assertEquals("Off", calendarSummary(CalendarPrefs.State(read = false, write = false)))
        assertEquals("Reads events", calendarSummary(CalendarPrefs.State(read = true, write = false)))
        assertEquals("Reads events, asks before changes", calendarSummary(CalendarPrefs.State(read = true, write = true)))
        assertEquals("Gmail with an app password", mailSummary(MailUiState()))
        assertEquals("me@example.com", mailSummary(MailUiState(connected = true, address = "me@example.com")))
    }

    @Test
    fun `server fields take a host with an optional port`() {
        assertEquals("" to null, parseMailServer("  "))
        assertEquals("imap.example.com" to null, parseMailServer("IMAP.Example.com"))
        assertEquals("smtp.example.com" to 587, parseMailServer("smtp.example.com:587"))
        assertNull(parseMailServer("smtp.example.com:99999"))
        assertNull(parseMailServer("https://smtp.example.com"))
        assertNull(parseMailServer("smtp example"))
    }

    @Test
    fun `the status is asked for on connect and shown without a password`() {
        val (vm, t) = connected()
        assertTrue(t.sent.any { it.type == "mail.status" })
        vm.handleFrame("mail.status", JSONObject().put("connected", true).put("address", "me@gmail.com").put("imapHost", "imap.gmail.com"))
        val mail = vm.state.value.mail
        assertTrue(mail.loaded && mail.connected)
        assertEquals("me@gmail.com", mail.address)
        assertEquals("imap.gmail.com", mail.imapHost)
    }

    @Test
    fun `connect sends the account once and reports success`() {
        val (vm, t) = connected()
        vm.connectMail(" me@gmail.com ", "abcd efgh ijkl mnop")
        val frame = t.last("mail.connect")!!.payload
        assertEquals("me@gmail.com", frame.getString("address"))
        assertEquals("abcd efgh ijkl mnop", frame.getString("password"))
        assertFalse(frame.has("imapHost"))
        assertTrue(vm.state.value.mail.busy)
        // A second tap while checking does nothing.
        vm.connectMail("me@gmail.com", "x")
        assertEquals(1, t.sent.count { it.type == "mail.connect" })

        val statusBefore = t.sent.count { it.type == "mail.status" }
        vm.handleFrame("mail.connected", JSONObject().put("ok", true).put("address", "me@gmail.com"))
        assertFalse(vm.state.value.mail.busy)
        assertTrue(vm.state.value.mail.notice!!.startsWith("Mail connected"))
        assertEquals(statusBefore + 1, t.sent.count { it.type == "mail.status" })
        // The password is not kept anywhere in UI state.
        assertFalse(vm.state.value.toString().contains("abcd efgh"))
    }

    @Test
    fun `other servers go with their ports`() {
        val (vm, t) = connected()
        vm.connectMail("me@example.org", "secret-for-test", imap = "imap.example.org", smtp = "smtp.example.org:587")
        val frame = t.last("mail.connect")!!.payload
        assertEquals("imap.example.org", frame.getString("imapHost"))
        assertFalse(frame.has("imapPort"))
        assertEquals("smtp.example.org", frame.getString("smtpHost"))
        assertEquals(587, frame.getInt("smtpPort"))
    }

    @Test
    fun `bad input never reaches the runtime and a refusal shows the reason`() {
        val (vm, t) = connected()
        vm.connectMail("not-an-address", "pw")
        assertEquals("Enter your full email address.", vm.state.value.mail.error)
        vm.connectMail("me@gmail.com", " ")
        assertEquals("Enter the app password.", vm.state.value.mail.error)
        vm.connectMail("me@example.org", "pw", imap = "imap.example.org:0")
        assertTrue(vm.state.value.mail.error!!.startsWith("A mail server looks wrong"))
        assertNull(t.last("mail.connect"))

        vm.connectMail("me@gmail.com", "wrong")
        vm.handleFrame("mail.connected", JSONObject().put("ok", false).put("error", "MAIL_SIGN_IN_FAILED").put("message", "The mail service did not accept that address and app password."))
        assertFalse(vm.state.value.mail.busy)
        assertEquals("The mail service did not accept that address and app password.", vm.state.value.mail.error)
    }

    @Test
    fun `disconnect deletes the account and refreshes the status`() {
        val (vm, t) = connected()
        vm.handleFrame("mail.status", JSONObject().put("connected", true).put("address", "me@gmail.com"))
        vm.disconnectMail()
        assertTrue(t.last("mail.disconnect") != null)
        vm.handleFrame("mail.disconnected", JSONObject().put("ok", true))
        vm.handleFrame("mail.status", JSONObject().put("connected", false))
        assertFalse(vm.state.value.mail.connected)
        assertTrue(vm.state.value.mail.notice!!.contains("deleted"))
    }
}
