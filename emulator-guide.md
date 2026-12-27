# PocketAgents — Android Emulator & On-Device Testing Guide

This guide is the canonical reference for all agents and contributors on running, testing, and managing the local Android emulator for the **PocketAgents** project.

---

## 1. Environment & Paths

All tools are configured in user space without requiring full Android Studio:

- **JDK 21**: `/opt/homebrew/opt/openjdk@21`
- **Android SDK Root**: `~/Library/Android/sdk` (`$HOME/Library/Android/sdk`)
- **ADB**: `~/Library/Android/sdk/platform-tools/adb`
- **Emulator Binary**: `~/Library/Android/sdk/emulator/emulator`
- **Target AVD**: `test_arm64` (Android 15 / API 35, ARM64 `arm64-v8a`)
- **Preinstalled Apps**: PocketAgents (`com.pocketagents`), Termux (`com.termux`)

Export environment variables before running emulator or adb commands:

```bash
export ANDROID_HOME="$HOME/Library/Android/sdk"
export ANDROID_SDK_ROOT="$HOME/Library/Android/sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
export JAVA_HOME="/opt/homebrew/opt/openjdk@21"
```

---

## 2. Emulator Lifecycle Operations

### Check If Emulator Is Already Running

```bash
pgrep -fl qemu || pgrep -fl emulator
~/Library/Android/sdk/platform-tools/adb devices
```
If `emulator-5554` is already listed as `device`, **do not launch another instance** (attempting to launch multiple instances on the same AVD causes a fatal error).

---

### Start the Emulator (Headless Background Daemon)

To minimize CPU, GPU, and battery load, run the emulator headless without window or audio:

```bash
export ANDROID_HOME="$HOME/Library/Android/sdk"
export ANDROID_SDK_ROOT="$HOME/Library/Android/sdk"

$ANDROID_HOME/emulator/emulator \
  -avd test_arm64 \
  -no-window \
  -gpu off \
  -no-audio \
  -no-boot-anim
```

---

### Wait for Boot to Complete

Run this to block until the OS has finished booting:

```bash
export ANDROID_HOME="$HOME/Library/Android/sdk"
$ANDROID_HOME/platform-tools/adb wait-for-device
while [ "$($ANDROID_HOME/platform-tools/adb shell getprop sys.boot_completed | tr -d '\r')" != "1" ]; do
  sleep 1
done
echo "Emulator is fully booted and ready"
```

---

### Gracefully Shut Down the Emulator

When testing or screenshots are complete, cleanly shut down the emulator to save host resources:

```bash
export ANDROID_HOME="$HOME/Library/Android/sdk"
$ANDROID_HOME/platform-tools/adb emu kill
```

Verify the process exited:
```bash
pgrep -fl qemu || echo "Clean: No emulator running"
```

---

## 3. App Build, Deploy & Launch

### Compile & Build Debug APK

```bash
cd android
JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew assembleDebug
```

The APK will be located at:
`android/app/build/outputs/apk/debug/app-debug.apk`

---

### Install to Running Emulator

```bash
~/Library/Android/sdk/platform-tools/adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

---

### Launch PocketAgents App

```bash
~/Library/Android/sdk/platform-tools/adb shell am start -n com.pocketagents/.MainActivity
```

---

### Capture Screenshots

To verify UI fidelity against the Direction A Instrument Panel design system:

```bash
~/Library/Android/sdk/platform-tools/adb exec-out screencap -p > /tmp/pocketagents_screenshot.png
```

---

### Stream App Logs

Filter logcat specifically for PocketAgents and Supervisor:

```bash
~/Library/Android/sdk/platform-tools/adb logcat -d -s PocketAgents SupervisorService BridgeClient LifecycleStateMachine
```

---

## 4. Troubleshooting & Quick Fixes

| Issue | Cause | Fix |
|---|---|---|
| `Running multiple emulators with the same AVD is an experimental feature` | Emulator is already running in background | Check `pgrep -fl qemu`. Use existing instance or kill with `adb emu kill`. |
| `Cannot find valid sdk root path` | Missing `ANDROID_HOME` / `ANDROID_SDK_ROOT` | Ensure both env vars point to `$HOME/Library/Android/sdk`. |
| `adb: command not found` | PATH does not include platform-tools | Use full path `~/Library/Android/sdk/platform-tools/adb`. |
| `Gradle error: Unsupported class file major version 65` | Wrong Java version used | Set `JAVA_HOME=/opt/homebrew/opt/openjdk@21`. |
| Emulator hanging or slow | Snapshot corruption | Start once with `-no-snapshot-load` to boot clean. |
