#!/usr/bin/env bash
# PocketAgents — prerequisite doctor.
#
# Checks that the toolchain needed to build and run PocketAgents is present,
# and prints concrete install instructions for anything missing.
#
# Usage: ./scripts/doctor.sh [--android] [--cloud] [--fix]
#
#   --android   Also check Android SDK / NDK / adb / emulator prerequisites.
#   --cloud     Also check Docker prerequisite for the cloud (host=node) path.
#   --fix       Attempt to install missing prerequisites (macOS Homebrew only).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

CHECK_ANDROID=0
CHECK_CLOUD=0
AUTO_FIX=0
for arg in "$@"; do
  case "$arg" in
    --android) CHECK_ANDROID=1 ;;
    --cloud)   CHECK_CLOUD=1 ;;
    --fix)     AUTO_FIX=1 ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

FAIL=0
WARN=0

log()   { printf '  [info]  %s\n' "$*"; }
ok()    { printf '  [ok]    %s\n' "$*"; }
warn()  { printf '  [warn]  %s\n' "$*"; WARN=$((WARN+1)); }
fail()  { printf '  [FAIL]  %s\n' "$*"; FAIL=$((FAIL+1)); }
note()  { printf '      %s\n' "$*"; }

have() { command -v "$1" >/dev/null 2>&1; }

section() { printf '\n=== %s ===\n' "$*"; }

# ---------------------------------------------------------------------------
# Node 24
# ---------------------------------------------------------------------------
section "Node.js (requires v24)"
if have node; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [[ "$NODE_MAJOR" == "24" ]]; then
    ok "node $(node --version)"
  else
    fail "node $(node --version) — PocketAgents requires Node 24"
    note "  Install:  nvm install 24  (or brew install node@24 on macOS)"
    note "  Then:     nvm use 24   (or export PATH=/opt/homebrew/opt/node@24/bin:\$PATH)"
  fi
else
  fail "node not found"
  note "  Install:  nvm install 24   (recommended)"
  note "  Or:       brew install node@24   (macOS)"
fi

# ---------------------------------------------------------------------------
# npm
# ---------------------------------------------------------------------------
section "npm"
if have npm; then
  ok "npm $(npm --version)"
else
  fail "npm not found (comes with Node)"
fi

# ---------------------------------------------------------------------------
# Android Toolchain (JDK 21, Gradle wrapper, Android SDK / NDK / adb)
# ---------------------------------------------------------------------------
if [[ "$CHECK_ANDROID" == "1" ]]; then
  section "JDK 21 (Android builds)"
  # Auto-detect JAVA_HOME if unset
  if [[ -z "${JAVA_HOME:-}" ]]; then
    if [[ -d /opt/homebrew/opt/openjdk@21 ]]; then
      JAVA_HOME=/opt/homebrew/opt/openjdk@21
    elif command -v /usr/libexec/java_home >/dev/null 2>&1; then
      JAVA_HOME="$(/usr/libexec/java_home -v 21 2>/dev/null || true)"
    elif compgen -G "/usr/lib/jvm/java-21-openjdk*" >/dev/null 2>&1; then
      JAVA_HOME="$(compgen -G "/usr/lib/jvm/java-21-openjdk*" | head -1)"
    fi
  fi

  if [[ -n "${JAVA_HOME:-}" ]] && [[ -d "$JAVA_HOME" ]]; then
    JAVA_VER="$("$JAVA_HOME/bin/java" -version 2>&1 | head -1 | grep -oE '[0-9]+(\.[0-9]+)?' | head -1 || true)"
    if [[ "$JAVA_VER" == "21"* ]]; then
      ok "JAVA_HOME=$JAVA_HOME (java $JAVA_VER)"
    else
      fail "JAVA_HOME=$JAVA_HOME but java reports $JAVA_VER — need JDK 21"
      note "  macOS:  brew install openjdk@21   then export JAVA_HOME=/opt/homebrew/opt/openjdk@21"
    fi
  elif have java; then
    JAVA_VER="$(java -version 2>&1 | head -1 | grep -oE '[0-9]+(\.[0-9]+)?' | head -1 || true)"
    if [[ "$JAVA_VER" == "21"* ]]; then
      ok "java $JAVA_VER (on PATH, JAVA_HOME not set)"
      note "  Tip:    export JAVA_HOME=\$(/usr/libexec/java_home -v 21)"
    else
      fail "java $JAVA_VER on PATH — need JDK 21"
      note "  Install JDK 21 and set JAVA_HOME"
    fi
  else
    fail "java not found — JDK 21 required for Gradle builds"
    note "  macOS:  brew install openjdk@21"
    note "  Linux:  sudo apt-get install openjdk-21-jdk   (or your distro's JDK 21 package)"
  fi

  section "Gradle wrapper (Android)"
  if [[ -x android/gradlew ]]; then
    ok "android/gradlew present"
  else
    fail "android/gradlew not executable"
    note "  Run:  chmod +x android/gradlew"
  fi

  section "Android SDK (API 35, build-tools 35.0.0)"
  ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
  if [[ -d "$ANDROID_HOME" ]]; then
    ok "ANDROID_HOME=$ANDROID_HOME"
  else
    fail "ANDROID_HOME not set or directory missing ($ANDROID_HOME)"
    note "  Install Android SDK command-line tools, then:"
    note "    export ANDROID_HOME=\"\$HOME/Library/Android/sdk\""
    note "    export ANDROID_SDK_ROOT=\"\$HOME/Library/Android/sdk\""
    note "    export PATH=\"\$ANDROID_HOME/platform-tools:\$ANDROID_HOME/emulator:\$PATH\""
  fi

  if [[ -d "$ANDROID_HOME" ]]; then
    if [[ -x "$ANDROID_HOME/platform-tools/adb" ]] || have adb; then
      ok "adb present"
    else
      fail "adb not found at \$ANDROID_HOME/platform-tools/adb or PATH"
      note "  Run:  sdkmanager \"platform-tools\""
    fi

    if [[ -d "$ANDROID_HOME/platforms/android-35" ]]; then
      ok "Android SDK platform 35 installed"
    else
      fail "Android SDK platform 35 missing"
      note "  Run:  sdkmanager \"platforms;android-35\""
    fi

    if [[ -d "$ANDROID_HOME/build-tools/35.0.0" ]]; then
      ok "Android build-tools 35.0.0 installed"
    else
      fail "Android build-tools 35.0.0 missing"
      note "  Run:  sdkmanager \"build-tools;35.0.0\""
    fi

    section "Android NDK (nodejs-mobile native runtime)"
    NDK_DIR="${ANDROID_NDK_HOME:-}"
    if [[ -z "$NDK_DIR" ]]; then
      # Heuristic: find latest NDK under $ANDROID_HOME/ndk
      NDK_DIR="$(ls -d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -1 || true)"
    fi
    if [[ -n "$NDK_DIR" && -d "$NDK_DIR" ]]; then
      ok "NDK found at $NDK_DIR"
    else
      fail "Android NDK not found (set ANDROID_NDK_HOME or install one under \$ANDROID_HOME/ndk)"
      note "  Run:  sdkmanager \"ndk;27.2.12479018\"   (or latest)"
      note "  Then: export ANDROID_NDK_HOME=\"\$ANDROID_HOME/ndk/<version>\""
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Docker (cloud / host=node)
# ---------------------------------------------------------------------------
if [[ "$CHECK_CLOUD" == "1" ]]; then
  section "Docker (cloud / host=node installation)"
  if have docker; then
    ok "docker $(docker --version | awk '{print $3}' | tr -d ',')"
    if docker info >/dev/null 2>&1; then
      ok "Docker daemon reachable"
    else
      fail "Docker daemon not running"
      note "  Start Docker Desktop, then try again"
    fi
  else
    fail "docker not found"
    note "  Install:  https://docs.docker.com/engine/install/"
    note "  macOS:    brew install --cask docker"
  fi

  if docker compose version >/dev/null 2>&1; then
    ok "docker compose $(docker compose version --short 2>/dev/null || docker compose version)"
  else
    fail "docker compose plugin not found"
    note "  Install the Docker Compose plugin for your Docker edition"
  fi
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
section "Summary"
if [[ "$FAIL" == "0" ]]; then
  printf 'All required prerequisites are present%s.\n\n' "${WARN:+( $WARN warnings )}"
else
  printf '%d prerequisite check(s) failed. Fix the items above before installing.\n\n' "$FAIL"
fi

if [[ "$AUTO_FIX" == "1" ]]; then
  section "Auto-fix (macOS Homebrew)"
  if ! have brew; then
    fail "Homebrew not found — cannot auto-fix. Install https://brew.sh first."
  else
    if ! have node || [[ "$(node -p 'process.versions.node.split(".")[0]')" != "24" ]]; then
      log "Installing node@24..."
      brew install node@24 || true
    fi
    if ! have java || ! java -version 2>&1 | grep -q '21'; then
      log "Installing openjdk@21..."
      brew install openjdk@21 || true
    fi
    log "Re-run: ./scripts/doctor.sh"
  fi
fi

exit "$FAIL"
