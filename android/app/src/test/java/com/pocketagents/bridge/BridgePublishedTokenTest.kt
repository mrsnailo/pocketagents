package com.pocketagents.bridge

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BridgePublishedTokenTest {
    @Test fun `reconnects take the token published for their port`() {
        val file = File.createTempFile("bridge_auth", ".json").apply { deleteOnExit() }
        file.writeText("""{"port":8788,"token":"fresh"}""")
        assertEquals("fresh", BridgeClient.publishedToken(file, "ws://127.0.0.1:8788"))
        // Another port (a debug host runtime) or no file keeps the client's own token.
        assertNull(BridgeClient.publishedToken(file, "ws://127.0.0.1:9999"))
        assertNull(BridgeClient.publishedToken(null, "ws://127.0.0.1:8788"))
        file.writeText("""{"port":8788,"token":""}""")
        assertNull(BridgeClient.publishedToken(file, "ws://127.0.0.1:8788"))
    }
}
