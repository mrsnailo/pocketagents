#!/usr/bin/env bash
# PocketAgents — unified development install.
#
# One command to go from a fresh clone to a running app on an emulator or device.
#
#   ./scripts/install.sh                # deps → runtime bundle → APK → install → launch
#   ./scripts/install.sh --no-android   # skip Android (runtime bundle only, host=node)
#   ./scripts/install.sh --cloud        # Docker host=node path instead of Android
#   ./scripts/install.sh --no-launch    # build and install, but do not launch
#
# Environment (optional overrides):
#   JAVA_HOME, ANDROID_HOME, ANDROID_SDK_ROOT, ANDROID_NDK_HOME, BRIDGE_TOKEN
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

DO_ANDROID=1
DO_CLOUD=0
DO_LAUNCH=1
SERIAL=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-android) DO_ANDROID=0; shift ;;
    --cloud)      DO_CLOUD=1; DO_ANDROID=0; shift ;;
    --no-launch)  DO_LAUNCH=0; shift ;;
    --serial|-s)
      if [[ $# -lt 2 ]]; then
        echo "Error: --serial requires a device/emulator ID" >&2
        exit 2
      fi
      SERIAL="$2"
      shift 2
      ;;
    --help|-h)
      echo "Usage: ./scripts/install.sh [--no-android] [--cloud] [--no-launch] [--serial <id>]"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

step() { printf '\n====> %s\n' "$*"; }
log()  { printf '      %s\n' "$*"; }

# ---------------------------------------------------------------------------
# Pre-flight environment configuration
# ---------------------------------------------------------------------------
# Ensure JAVA_HOME for Gradle & doctor
if [[ -z "${JAVA_HOME:-}" ]]; then
  if [[ -d /opt/homebrew/opt/openjdk@21 ]]; then
    export JAVA_HOME=/opt/homebrew/opt/openjdk@21
    log "Set JAVA_HOME=/opt/homebrew/opt/openjdk@21 (default for this project)"
  elif command -v /usr/libexec/java_home >/dev/null 2>&1; then
    DETECTED_JAVA="$(/usr/libexec/java_home -v 21 2>/dev/null || true)"
    if [[ -n "$DETECTED_JAVA" && -d "$DETECTED_JAVA" ]]; then
      export JAVA_HOME="$DETECTED_JAVA"
      log "Set JAVA_HOME=$JAVA_HOME via /usr/libexec/java_home"
    fi
  elif compgen -G "/usr/lib/jvm/java-21-openjdk*" >/dev/null 2>&1; then
    export JAVA_HOME="$(compgen -G "/usr/lib/jvm/java-21-openjdk*" | head -1)"
    log "Set JAVA_HOME=$JAVA_HOME (Linux OpenJDK 21)"
  fi
fi
if [[ -n "${JAVA_HOME:-}" && -d "$JAVA_HOME/bin" ]]; then
  export PATH="$JAVA_HOME/bin:$PATH"
fi

# Ensure ANDROID_HOME & platform-tools PATH
if [[ -z "${ANDROID_HOME:-}" ]]; then
  if [[ -n "${ANDROID_SDK_ROOT:-}" && -d "$ANDROID_SDK_ROOT" ]]; then
    export ANDROID_HOME="$ANDROID_SDK_ROOT"
  elif [[ -d "$HOME/Library/Android/sdk" ]]; then
    export ANDROID_HOME="$HOME/Library/Android/sdk"
    export ANDROID_SDK_ROOT="$ANDROID_HOME"
    log "Set ANDROID_HOME=$ANDROID_HOME (default macOS location)"
  fi
fi
if [[ -n "${ANDROID_HOME:-}" ]]; then
  export ANDROID_SDK_ROOT="$ANDROID_HOME"
  [[ -d "$ANDROID_HOME/platform-tools" ]] && export PATH="$ANDROID_HOME/platform-tools:$PATH"
  [[ -d "$ANDROID_HOME/emulator" ]] && export PATH="$ANDROID_HOME/emulator:$PATH"
fi

# ---------------------------------------------------------------------------
# 0. Prerequisite check
# ---------------------------------------------------------------------------
step "Checking prerequisites"
if [[ ! -x scripts/doctor.sh ]]; then
  chmod +x scripts/doctor.sh
fi
DOCTOR_ARGS=""
if [[ "$DO_CLOUD" == "1" ]]; then
  DOCTOR_ARGS="--cloud"
elif [[ "$DO_ANDROID" == "1" ]]; then
  DOCTOR_ARGS="--android"
fi

./scripts/doctor.sh $DOCTOR_ARGS || {
  log "Prerequisite check failed. Fix the FAIL items above, then re-run."
  log "Tip: ./scripts/doctor.sh --fix   (macOS Homebrew only)"
  exit 1
}

# ---------------------------------------------------------------------------
# 1. Install npm dependencies
# ---------------------------------------------------------------------------
step "Installing npm dependencies (workspaces: runtime, shared)"
npm install --no-audit --no-fund

# ---------------------------------------------------------------------------
# 2. Build the runtime bundle (esbuild → dist/index.js)
# ---------------------------------------------------------------------------
step "Building runtime bundle (esbuild, Node 24 target)"
(cd runtime && npm run build)

# ---------------------------------------------------------------------------
# 3. Android path: fetch nodejs-mobile native runtime + build APK
# ---------------------------------------------------------------------------
APK_PATH=""
if [[ "$DO_ANDROID" == "1" ]]; then
  step "Fetching nodejs-mobile native runtime (arm64-v8a, NDK build)"
  ./scripts/fetch-node-runtime.sh arm64-v8a

  step "Building bundled git (arm64-v8a, NDK cross-compile; cached after the first run)"
  ./scripts/build-git-android.sh arm64-v8a

  step "Building Android debug APK (Gradle, bundles runtime into assets)"
  (cd android && ./gradlew assembleDebug)

  APK_PATH="android/app/build/outputs/apk/debug/app-debug.apk"
  if [[ ! -f "$APK_PATH" ]]; then
    log "ERROR: expected APK not found at $APK_PATH"
    exit 1
  fi
  BYTES=$(wc -c < "$APK_PATH")
  log "APK: $APK_PATH ($BYTES bytes)"
fi

# ---------------------------------------------------------------------------
# 4. Cloud path: Docker host=node
# ---------------------------------------------------------------------------
if [[ "$DO_CLOUD" == "1" ]]; then
  step "Cloud (Docker host=node) installation"
  if [[ ! -f .env ]] && [[ -f .env.example ]]; then
    cp .env.example .env
    log "Created .env from .env.example — edit it (BRIDGE_TOKEN is required)"
  fi
  if ! grep -q 'BRIDGE_TOKEN=' .env 2>/dev/null || grep -q 'BRIDGE_TOKEN=change-me' .env 2>/dev/null; then
    TOKEN="$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | xxd -p -c 64)"
    if grep -q 'BRIDGE_TOKEN=' .env 2>/dev/null; then
      sed -i.bak "s/^BRIDGE_TOKEN=.*/BRIDGE_TOKEN=$TOKEN/" .env
    else
      printf '\nBRIDGE_TOKEN=%s\n' "$TOKEN" >> .env
    fi
    rm -f .env.bak
    log "Generated BRIDGE_TOKEN in .env"
  fi
  # Ensure POCKET_AGENTS_TOKEN is synchronized in .env
  TOKEN_VAL="$(grep -E '^BRIDGE_TOKEN=' .env | head -1 | cut -d= -f2-)"
  if grep -q 'POCKET_AGENTS_TOKEN=' .env 2>/dev/null; then
    sed -i.bak "s/^POCKET_AGENTS_TOKEN=.*/POCKET_AGENTS_TOKEN=$TOKEN_VAL/" .env
    rm -f .env.bak
  else
    printf 'POCKET_AGENTS_TOKEN=%s\n' "$TOKEN_VAL" >> .env
  fi

  step "Building and starting Docker container"
  docker compose up -d --build

  log "Cloud runtime starting. Wait for the healthcheck, then connect:"
  log "  ws://127.0.0.1:5050   (token from .env: BRIDGE_TOKEN)"
  log "  Data dir: ./data (mounted volume)"
  log "  Logs:     docker compose logs -f pocket-agents-runtime"
  exit 0
fi

# ---------------------------------------------------------------------------
# 5. Install APK to emulator or device
# ---------------------------------------------------------------------------
if [[ "$DO_ANDROID" == "1" ]]; then
  step "Installing APK to emulator/device"
  ADB_BIN="adb"
  if [[ -n "${ANDROID_HOME:-}" && -x "$ANDROID_HOME/platform-tools/adb" ]]; then
    ADB_BIN="$ANDROID_HOME/platform-tools/adb"
  fi

  DEVICES=($("$ADB_BIN" devices 2>/dev/null | grep -E '\bdevice\b' | awk '{print $1}' || true))
  if [[ ${#DEVICES[@]} -eq 0 ]]; then
    log "No authorized emulator/device found via adb."
    log "Start one (see emulator-guide.md), e.g.:"
    log "  ${ANDROID_HOME:-~/Library/Android/sdk}/emulator/emulator -avd test_arm64 -no-window -gpu off -no-audio"
    log "  $ADB_BIN wait-for-device"
    exit 1
  fi

  TARGET_SERIAL="$SERIAL"
  if [[ -z "$TARGET_SERIAL" ]]; then
    if [[ ${#DEVICES[@]} -gt 1 ]]; then
      TARGET_SERIAL="${DEVICES[0]}"
      log "Multiple devices connected (${DEVICES[*]}). Targeting first device: $TARGET_SERIAL (override with --serial <id>)"
    else
      TARGET_SERIAL="${DEVICES[0]}"
    fi
  fi

  "$ADB_BIN" -s "$TARGET_SERIAL" install -r "$APK_PATH"
  log "APK installed on $TARGET_SERIAL"

  if [[ "$DO_LAUNCH" == "1" ]]; then
    step "Launching PocketAgents on $TARGET_SERIAL"
    "$ADB_BIN" -s "$TARGET_SERIAL" shell am start -n com.pocketagents/.MainActivity
    log "Launched com.pocketagents/.MainActivity"
    log "Logs:   $ADB_BIN -s $TARGET_SERIAL logcat -s PocketAgents SupervisorService BridgeClient LifecycleStateMachine"
    log "Screen: $ADB_BIN -s $TARGET_SERIAL exec-out screencap -p > /tmp/pocketagents_screenshot.png"
  else
    log "Build complete. Install later with:"
    log "  $ADB_BIN -s $TARGET_SERIAL install -r $APK_PATH"
    log "  $ADB_BIN -s $TARGET_SERIAL shell am start -n com.pocketagents/.MainActivity"
  fi
fi

step "Done."
