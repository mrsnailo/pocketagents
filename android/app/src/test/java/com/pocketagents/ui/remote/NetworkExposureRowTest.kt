package com.pocketagents.ui.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkExposureRowTest {
    @Test fun `off is private`() =
        assertEquals("Private to this phone", networkExposureRow(RemoteAccessUi(enabled = false)).first)

    @Test fun `on over wifi names the address`() {
        val (head, sub) = networkExposureRow(RemoteAccessUi(enabled = true, wifiListening = true, wifiAddress = "192.168.1.101", port = 8790))
        assertEquals("Remote access is on", head)
        assertTrue(sub, sub.contains("192.168.1.101:8790"))
    }

    @Test fun `on over usb only`() =
        assertTrue(networkExposureRow(RemoteAccessUi(enabled = true)).second.contains("USB"))
}
