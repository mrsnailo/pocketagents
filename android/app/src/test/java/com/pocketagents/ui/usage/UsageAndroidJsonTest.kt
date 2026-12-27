package com.pocketagents.ui.usage

import com.pocketagents.ui.FakeTransport
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Exercise Android's JSONObject, whose NULL coercion differs from org.json on the JVM. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class UsageAndroidJsonTest {
    @Test fun `Android JSON null ends activity pagination`() {
        val transport = FakeTransport()
        val vm = UsageViewModel.createForTest(transport)
        try {
            vm.connect()
            val response = JSONObject("""{"rows":[],"nextCursor":null,"error":null}""")
            // This is the platform behavior that previously sent cursor="null".
            assertEquals("null", response.optString("nextCursor", "fallback"))
            response.put("queryId", transport.last("usage.turns")!!.payload.getString("queryId"))
            transport.emit("usage.turns", response)
            assertNull(vm.uiState.activityCursor)
            assertFalse(vm.uiState.activityHasMore)
            assertNull(vm.uiState.error)
        } finally { vm.disconnect() }
    }
}
