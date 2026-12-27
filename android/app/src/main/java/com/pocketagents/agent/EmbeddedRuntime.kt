package com.pocketagents.agent

import java.io.File

/**
 * Layout and environment contract for the embedded Node runtime.
 *
 * Kept free of Android framework types so it is unit-testable on the JVM; the
 * service layer passes in paths from [android.content.pm.ApplicationInfo] and
 * [android.content.Context].
 *
 * Packaging: `libnode.so` (nodejs-mobile Node 24) and `libnode_bin.so` (the launcher
 * shim that calls `node::Start`) are extracted by the package manager into
 * `applicationInfo.nativeLibraryDir`, the only directory Android 10+ allows executing
 * binaries from. The JS bundle and SQL migrations travel as APK assets and are
 * unpacked into `filesDir/runtime`.
 *
 * Git ships the same way (`libgit.so`, `libgit_remote_http.so`, built by
 * scripts/build-git-android.sh). The runtime symlinks them into `filesDir/git/exec` and
 * keeps git's hardened HOME in `filesDir/git/home`; project checkouts live under
 * `filesDir/workspaces/<projectId>/repo`, never in the data (database) directory.
 */
object EmbeddedRuntime {

    /** Launcher executable, packaged as jniLibs/<abi>/libnode_bin.so. */
    const val NODE_LAUNCHER = "libnode_bin.so"

    /** nodejs-mobile runtime shared object, loaded by the launcher. */
    const val NODE_LIBRARY = "libnode.so"

    /** Marks which APK build the unpacked assets came from. */
    const val ASSET_STAMP = "asset_version"

    const val RUNTIME_DIR = "runtime"
    const val DATA_DIR = "data"
    const val MIGRATIONS_DIR = "migrations"

    /** Root of per-project workspaces (`<projectId>/repo`). */
    const val WORKSPACES_DIR = "workspaces"

    /** Git state: `exec/` symlinks to the bundled binaries and `home/` (global config). */
    const val GIT_DIR = "git"

    /** Bundled git executable, packaged as jniLibs/<abi>/libgit.so. */
    const val GIT_EXECUTABLE = "libgit.so"

    /** Bundled git-remote-https helper, packaged as jniLibs/<abi>/libgit_remote_http.so. */
    const val GIT_REMOTE_HTTPS = "libgit_remote_http.so"

    enum class LaunchMode {
        /** Execute the packaged Node runtime from :agent. */
        EMBEDDED,

        /** No arm64 runtime packaged; pair with a host runtime over the bridge. */
        HOST_BRIDGE,
    }

    fun launcherPath(nativeLibraryDir: String): File = File(nativeLibraryDir, NODE_LAUNCHER)

    fun nodeLibraryPath(nativeLibraryDir: String): File = File(nativeLibraryDir, NODE_LIBRARY)

    /**
     * Both the launcher and its runtime must be present: the package manager may fail
     * to extract one of them on an ABI we did not package.
     */
    fun launchMode(nativeLibraryDir: String): LaunchMode =
        if (launcherPath(nativeLibraryDir).isFile && nodeLibraryPath(nativeLibraryDir).isFile) {
            LaunchMode.EMBEDDED
        } else {
            LaunchMode.HOST_BRIDGE
        }

    /** True when the unpacked assets are missing or came from a different APK build. */
    fun needsAssetUnpack(runtimeDir: File, stamp: String): Boolean {
        if (!File(runtimeDir, "index.js").isFile) return true
        val stampFile = File(runtimeDir, ASSET_STAMP)
        if (!stampFile.isFile) return true
        return stampFile.readText().trim() != stamp
    }

    /**
     * Environment for the Node process. The bridge stays loopback-only and the token is
     * per-launch, so the runtime never listens beyond 127.0.0.1.
     */
    fun environment(
        port: Int,
        token: String,
        runtimeDir: File,
        dataDir: File,
        homeDir: File,
        tmpDir: File,
        nativeLibraryDir: String,
        timeZone: String = java.util.TimeZone.getDefault().id,
        device: String = "",
    ): Map<String, String> = mapOf(
        // Named in the agent's environment block (date, time zone, device, model).
        "PA_TIMEZONE" to timeZone,
        "PA_DEVICE" to device,
        // R6: debug builds may add an MCP server on the phone itself over plain HTTP (testing only).
        "PA_DEV_LOOPBACK_MCP" to if (com.pocketagents.BuildConfig.DEBUG) "1" else "0",
        "BRIDGE_PORT" to port.toString(),
        "BRIDGE_TOKEN" to token,
        "BRIDGE_HOST" to "127.0.0.1",
        "DATA_DIR" to dataDir.absolutePath,
        "MIGRATIONS_DIR" to File(runtimeDir, MIGRATIONS_DIR).absolutePath,
        // Workspaces root, a sibling of the data dir (databases are never a workspace).
        "WORKSPACE_ROOT" to File(homeDir, WORKSPACES_DIR).absolutePath,
        "POCKETAGENTS_GIT_DIR" to File(homeDir, GIT_DIR).absolutePath,
        "POCKETAGENTS_NATIVE_LIB_DIR" to nativeLibraryDir,
        "NODE_ENV" to "production",
        "HOME" to homeDir.absolutePath,
        "TMPDIR" to tmpDir.absolutePath,
    )
}
