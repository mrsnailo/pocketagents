# PocketAgents — Installation

PocketAgents has two installation paths:

| Path | For | Command |
|------|-----|---------|
| **Dev (Android)** | Build & run on an emulator or physical device | `./scripts/install.sh` |
| **Cloud (Docker)** | Run the `host=node` runtime on a server/desktop | `./scripts/cloud-install.sh` |

Both paths start from a single command. The old 8-step manual process (npm install → fetch node runtime → esbuild → Gradle → adb install → launch) is now one command.

---

## Quick start: Android (dev)

```bash
# 1. Check prerequisites (fix anything it reports)
./scripts/doctor.sh --android

# 2. One-command install: deps → runtime bundle → APK → install → launch
./scripts/install.sh
```

That single command does, in order:

1. Verifies Node 24, JDK 21, Android SDK (API 35), build-tools 35.0.0, NDK, adb
2. `npm install` (workspaces: `runtime`, `shared`)
3. `cd runtime && npm run build` (esbuild → `dist/index.js`, Node 24 target)
4. `./scripts/fetch-node-runtime.sh` (downloads + strips pinned nodejs-mobile, compiles the launcher shim)
5. `cd android && ./gradlew assembleDebug` (bundles `dist/index.js` + SQL migrations into APK assets)
6. `adb install -r app-debug.apk` (to a running emulator or authorized device)
7. `adb shell am start -n com.pocketagents/.MainActivity` (launches the app)

### Skip steps & device options

```bash
# Build everything but do not launch the app
./scripts/install.sh --no-launch

# Runtime bundle only (skip Android entirely — for host=node development)
./scripts/install.sh --no-android

# Target a specific device/emulator when multiple are connected
./scripts/install.sh --serial emulator-5554
```

---

## Quick start: cloud (Docker, host=node)

```bash
./scripts/cloud-install.sh
```

This:

1. Copies `.env.example` → `.env` (if `.env` is missing) and generates a `BRIDGE_TOKEN`
2. `docker compose up -d --build` (multi-stage build: esbuild bundle → minimal Node 24 runtime)
3. Starts the container on `127.0.0.1:5050` (loopback only, zero inbound exposure)

Connect to it:

```
ws://127.0.0.1:5050   # token from .env: BRIDGE_TOKEN
```

Data lives in `./data` (mounted volume). Logs:

```bash
docker compose logs -f pocket-agents-runtime
```

Stop:

```bash
docker compose down
```

---

## Prerequisite doctor

Before installing, run:

```bash
./scripts/doctor.sh          # Universal base checks (Node 24 + npm)
./scripts/doctor.sh --android # Adds JDK 21, Gradle, Android SDK / NDK / adb checks
./scripts/doctor.sh --cloud   # Adds Docker daemon and compose plugin checks
./scripts/doctor.sh --fix     # macOS Homebrew: auto-install missing Node/JDK
```

It prints `ok`, `warn`, or `FAIL` for each item, with concrete install commands for anything missing.

---

## Environment variables

Copy the template and edit:

```bash
cp .env.example .env
# edit .env  (BRIDGE_TOKEN is required)
```

| Variable | Default | Meaning |
|----------|---------|---------|
| `BRIDGE_TOKEN` | *(required)* | Loopback WebSocket authentication token. Generate: `openssl rand -hex 32` |
| `POCKET_AGENTS_TOKEN` | *(synced)* | Alias for `BRIDGE_TOKEN` used by compose / supervisor |
| `BRIDGE_HOST` | `127.0.0.1` | Must be loopback only (networking rule) |
| `BRIDGE_PORT` | `8787` | Runtime bridge listen port (Docker uses `5050`) |
| `PORT` | `5050` | Compose alias for `BRIDGE_PORT` |
| `DATA_DIR` | `./data` | SQLite database directory (`/data` in Docker) |
| `HOST` | `node` | `node` (cloud/Desktop) or `android` (on-device) |
| `NODE_ENV` | `production` | Node environment |
| `PROJECT_ID` | `default` | Project-scoped database id |
| `WORKSPACE_ROOT` | `$DATA_DIR/workspaces` | Root of per-project workspaces (`<root>/<projectId>/repo`) |
| `POCKETAGENTS_GIT_BINARY` | `git` on `PATH` | Git used by the typed git tools on hosts (Android uses the bundled build) |
| `MIGRATIONS_DIR` | *(auto)* | SQL migrations directory (set automatically on Android/Docker) |

---

## Manual fallback (advanced)

If you prefer the step-by-step process:

```bash
npm install
cd runtime && npm run build && cd ..
./scripts/fetch-node-runtime.sh arm64-v8a
cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew assembleDebug
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n com.pocketagents/.MainActivity
```

See `emulator-guide.md` for emulator lifecycle (start, wait for boot, shutdown, screenshots, logs).

---

## What changed vs. the previous install

| Before | After |
|--------|-------|
| 8+ manual commands across npm/Gradle/adb | 1 command: `./scripts/install.sh` |
| Env vars scattered across docs | Centralized `.env.example` + `.env` |
| No prerequisite check | `./scripts/doctor.sh` with actionable fix hints |
| Cloud setup required manual `.env` + token | `./scripts/cloud-install.sh` auto-generates token |
| Docker token had to be set manually | Auto-generated `BRIDGE_TOKEN` in `.env` |
| No single install entry point | `scripts/install.sh` (dev) / `scripts/cloud-install.sh` (cloud) |
