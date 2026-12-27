package com.pocketagents.unit

import com.pocketagents.agent.EmbeddedRuntime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test
import java.io.File

class EmbeddedRuntimeEnvironmentTest {

    private val filesDir = File("/data/user/0/com.pocketagents/files")
    private val env = EmbeddedRuntime.environment(
        port = 8787,
        token = "t",
        runtimeDir = File(filesDir, EmbeddedRuntime.RUNTIME_DIR),
        dataDir = File(filesDir, EmbeddedRuntime.DATA_DIR),
        homeDir = filesDir,
        tmpDir = File("/data/user/0/com.pocketagents/cache"),
        nativeLibraryDir = "/data/app/~~x/com.pocketagents-y/lib/arm64",
        timeZone = "Asia/Dhaka",
        device = "Google Pixel 8, Android 15",
    )

    @Test
    fun `time zone and device reach the runtime without changing the process zone`() {
        assertEquals("Asia/Dhaka", env["PA_TIMEZONE"])
        assertEquals("Google Pixel 8, Android 15", env["PA_DEVICE"])
        assertEquals(null, env["TZ"])
    }

    @Test
    fun `workspaces root is files-workspaces, never the data directory`() {
        assertEquals("$filesDir/workspaces", env["WORKSPACE_ROOT"])
        assertNotEquals(env["DATA_DIR"], env["WORKSPACE_ROOT"])
        assertEquals("$filesDir/data", env["DATA_DIR"])
    }

    @Test
    fun `git state dir and native library dir reach the runtime`() {
        assertEquals("$filesDir/git", env["POCKETAGENTS_GIT_DIR"])
        assertEquals("/data/app/~~x/com.pocketagents-y/lib/arm64", env["POCKETAGENTS_NATIVE_LIB_DIR"])
    }

    @Test
    fun `bundled git binaries use the jniLibs names the build script produces`() {
        assertEquals("libgit.so", EmbeddedRuntime.GIT_EXECUTABLE)
        assertEquals("libgit_remote_http.so", EmbeddedRuntime.GIT_REMOTE_HTTPS)
    }
}
