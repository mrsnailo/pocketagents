import org.gradle.api.tasks.testing.Test

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
    id("io.github.takahirom.roborazzi")
}

android {
    namespace = "com.pocketagents"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.pocketagents"
        minSdk = 31
        targetSdk = 35
        versionCode = 16
        versionName = "0.11.0"
        testInstrumentationRunner = "com.pocketagents.security.ProviderCredentialInstrumentation"
    }

    packaging {
        jniLibs {
            // The embedded Node runtime (libnode.so + libnode_bin.so) must be extracted
            // into applicationInfo.nativeLibraryDir: Android 10+ only permits executing
            // binaries from there, never from app-writable storage (W^X / SELinux).
            useLegacyPackaging = true
        }
        dex {
            // Compress dex in the APK (extracted at install): keeps release assets under the 80 MB
            // release limit now that the app carries BouncyCastle and the Compose icon set.
            useLegacyPackaging = true
        }
        resources {
            // bcprov ships a multi-release OSGi manifest that collides with another jar's; unused on Android.
            excludes += "META-INF/versions/9/OSGI-INF/MANIFEST.MF"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
    testOptions {
        unitTests.isIncludeAndroidResources = true
    }
    kotlinOptions {
        jvmTarget = "17"
        freeCompilerArgs += "-opt-in=androidx.compose.foundation.layout.ExperimentalLayoutApi"
        freeCompilerArgs += "-opt-in=androidx.compose.material3.ExperimentalMaterial3Api"
        freeCompilerArgs += "-opt-in=androidx.compose.material3.ExperimentalMaterial3ExpressiveApi"
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.10.00"))
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core:1.7.8")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.animation:animation")

    // graphics-shapes for the node-shape morph (MaterialShapes replacement in M3 1.4.0).
    // R0 evidence (G0.1) claimed this dependency but it was not actually pinned on main;
    // R2 adds it here. Version pinned exact; cached offline.
    implementation("androidx.graphics:graphics-shapes:1.1.0")

    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Admin Gateway listener for the `pa` CLI (docs/pa-cli-design.md §3). Small, maintained
    // RFC 6455 server (~0.1 MB + slf4j-api) that binds one explicit address; OkHttp has no server.
    implementation("org.java-websocket:Java-WebSocket:1.6.0")
    implementation("com.google.code.gson:gson:2.10.1")
    // P-256 point arithmetic for SPAKE2 pairing (admin/Spake2.kt, RFC 9382). Only the EC math
    // classes are used; the TLS certificate comes from the Android Keystore, not from here.
    implementation("org.bouncycastle:bcprov-jdk18on:1.78.1")

    // Coil for image loading (DiceBear avatar badges in Chat & Agent screens)
    implementation("io.coil-kt:coil-compose:2.7.0")

    // EncryptedSharedPreferences for Keystore-backed provider credentials (future tier)
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    // WebKit for document start script injection (WebViewFeature, WebViewCompat)
    implementation("androidx.webkit:webkit:1.11.0")
    // Custom Tabs for MCP OAuth sign-in (R3): the provider page opens in the user's browser.
    implementation("androidx.browser:browser:1.8.0")

    // Serialization for NavState
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.6.3")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20260814")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.8.1")
    testImplementation("org.jetbrains.kotlin:kotlin-test:2.0.21")
    testImplementation("org.jetbrains.kotlin:kotlin-test-junit:2.0.21")

    // Robolectric for Android unit tests with SDK
    testImplementation("org.robolectric:robolectric:4.11.1")
    // Roborazzi for Compose screenshot testing
    testImplementation("io.github.takahirom.roborazzi:roborazzi:1.44.0-alpha03")
    testImplementation("io.github.takahirom.roborazzi:roborazzi-compose:1.44.0-alpha03")
    testImplementation("io.github.takahirom.roborazzi:roborazzi-junit-rule:1.44.0-alpha03")
    // Compose UI test harness on JVM (Robolectric)
    testImplementation("androidx.compose.ui:ui-test-junit4")
    implementation("androidx.compose.ui:ui-test-manifest")
    // AndroidX Test
    testImplementation("androidx.test:core:1.5.0")
    testImplementation("androidx.test.ext:junit:1.1.5")
    testImplementation("androidx.test:rules:1.5.0")
    testImplementation("androidx.test.uiautomator:uiautomator:2.2.0")
}

tasks.withType<Test> {
    testLogging {
        events("passed", "skipped", "failed", "standardError")
        showStandardStreams = true
    }

    // Heavy Robolectric screenshot tests (~1,100 screens) take 20+ minutes on CI and
    // only need to run when explicitly running Roborazzi tasks (verifyRoborazziDebug / recordRoborazziDebug).
    val isRoborazziTask = project.gradle.startParameter.taskNames.any { it.contains("roborazzi", ignoreCase = true) }
    if (!isRoborazziTask) {
        filter {
            excludeTestsMatching("*ScreenshotTest*")
        }
    }
}

/**
 * Bundles the PocketAgents runtime into the APK so it runs standalone on the phone
 * (no host `node dist/index.js`, no `adb reverse`).
 *
 * Sources (produced by `npm run build` in runtime/):
 *  - runtime/dist/index.js            -> assets/runtime/index.js
 *  - runtime/src/db/migrations/{global,project}/     -> assets/runtime/migrations/{global,project}/
 *
 * Run `(cd runtime && npm run build)` first; if the bundle is absent the task warns
 * and the agent falls back to the host bridge adapter (AgentService logs the reason).
 */
val runtimeProjectDir: File = rootProject.projectDir.parentFile.resolve("runtime")
val bundledRuntimeAssetsDir: File = layout.projectDirectory.dir("src/main/assets/runtime").asFile

val bundleRuntimeAssets by tasks.registering {
    group = "build"
    description = "Bundles runtime/dist/index.js and SQL migrations into APK assets."

    val distIndex = File(runtimeProjectDir, "dist/index.js")
    val migrationsRoot = File(runtimeProjectDir, "src/db/migrations")
    // Admin Gateway scope allowlist: one shared file for the phone, the runtime test and `pa`.
    val gatewayScopes = File(runtimeProjectDir.parentFile, "shared/protocol/gateway-scopes.json")
    val destination = bundledRuntimeAssetsDir

    inputs.property("runtimeVersion", providers.fileContents(
        rootProject.layout.projectDirectory.file("../VERSION")
    ).asText.orElse("unknown"))
    inputs.files(distIndex, migrationsRoot, gatewayScopes)
    outputs.dir(destination)

    doLast {
        destination.deleteRecursively()
        destination.mkdirs()
        if (distIndex.isFile) {
            distIndex.copyTo(File(destination, "index.js"), overwrite = true)
        } else {
            logger.warn(
                "bundleRuntimeAssets: ${distIndex.path} is missing - run `npm run build` in runtime/; " +
                    "the APK will fall back to the host bridge adapter"
            )
        }
        gatewayScopes.copyTo(File(destination, "gateway-scopes.json"), overwrite = true)
        for (sub in listOf("global", "project")) {
            val source = File(migrationsRoot, sub)
            if (!source.isDirectory) continue
            copy {
                from(source)
                into(File(destination, "migrations/$sub"))
                include("*.sql")
            }
        }
    }
}

// Both generateDebugAssets/mergeDebugAssets and assembleDebug hang off preBuild.
tasks.matching { it.name == "preBuild" }.configureEach {
    dependsOn(bundleRuntimeAssets)
}
