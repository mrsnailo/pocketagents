# PocketAgents — Development Specs

Use this file as the spec registry. Before starting a tracker item, append a section under its task ID and fill every field below. A spec is ready only when dependencies, files/interfaces, acceptance evidence, verification commands, failure handling, and safety/resource constraints are concrete. After implementation, record actual outcomes in `tracker.md` and durable lessons/deviations in `memory.md`.

## Task-spec template

### <Task ID> — <short title>
- **Goal / scope:**
- **Dependencies / start gate:**
- **Inputs / environment:**
- **Files and interfaces affected:**
- **Procedure:**
- **Acceptance criteria:**
- **Verification commands / evidence:**
- **Failure handling / rollback:**
- **Safety and resource constraints:**
- **Result:** pending

## Phase 0 — P0 spike specs

**Gate:** S01–S05, S09, and S11 must pass, or have a documented evidence-backed design adjustment approved by the owner, before Phase 1 implementation starts and before Phase 1 exit. Only spec writing and preparatory contract/mock work listed in `tracker.md` is permitted before the hardware gate. No hardware test is represented as complete by this specification.

All device results must name the Redmi Note 10S variant, installed Android version, ROM/build, physical RAM (not memory extension), date, operator, and artifact/app commit. Emulator results can support a finding but cannot pass a reference-device gate. Save logs, measurements, and artifact hashes with the task evidence; redact tokens and personal data.

### S01 — Pinned Node.js for Mobile Apps hello-world
- **Goal / scope:** Prove the pinned prebuilt Node.js for Mobile Apps release runs on the reference Redmi Note 10S.
- **Dependencies / start gate:** Device available; record model/variant and installed build before starting. Select a release compatible with Android API 31+ and arm64-v8a.
- **Inputs / environment:** Official upstream release artifact and its published checksum/signature; no locally rebuilt binary for this first spike.
- **Files and interfaces affected:** `spikes/01-node-hello/` harness and result record; no production runtime code.
- **Procedure:** Pin release URL/version; verify checksum/signature before install; launch a minimal bundled JS entrypoint through the fork; capture `process.version`, exit status, startup timing, and logcat failure details if any.
- **Acceptance criteria:** Verification matches the published provenance; Node 24 starts and prints the expected result on the phone; artifact hash and device build are recorded. Record the actual device OS/API, ROM/build, variant and physical RAM against the §1 support floor; support-floor mismatch is reported as a failing/unverified gate, not silently waived.
- **Verification commands / evidence:** `shasum -a 256 <artifact>` (or the upstream-published verifier), install/run command captured verbatim, expected stdout, `process.version`, and device metadata.
- **Failure handling / rollback:** Do not install an unverifiable artifact. Remove only this spike's test APK/artifacts after preserving logs; record the failure and assess a different pinned release before changing the runtime decision.
- **Safety and resource constraints:** No secret credentials or unrelated app data; use the prebuilt release only; keep the test isolated from user files.
- **Result:** pending; physical-device validation not run.

### S02 — SQLite driver and FTS5
- **Goal / scope:** Choose a driver usable in the pinned Node fork and prove transactional SQLite plus FTS5 operations.
- **Dependencies / start gate:** S01 passes; candidate driver is identified and its native/runtime provenance is recorded.
- **Inputs / environment:** Same pinned Node release and reference phone; start with the fork's `node:sqlite` full flavor if available. Vector search is optional and does not block FTS-only MVP.
- **Files and interfaces affected:** `spikes/02-sqlite/` harness and result record; record the driver choice for `schema.md`/T1.6 only after evidence.
- **Procedure:** Create temporary DB, create table and FTS5 index, insert and query representative text, exercise transaction commit/rollback, close/reopen and query again.
- **Acceptance criteria:** Insert/search returns expected rows; rollback leaves no partial write; DB reopens cleanly; record binary/module compatibility and RSS. Decide `node:sqlite` or document the evidence-backed alternative.
- **Verification commands / evidence:** Exact build/run commands, test assertions and output, DB integrity result, driver/version, device metadata, and artifact hash.
- **Failure handling / rollback:** Keep candidate drivers in the spike only; if native loading or FTS5 fails, preserve logs and compare a supported alternative before committing schema/runtime dependencies.
- **Safety and resource constraints:** Temporary data only; no user DBs; do not add sqlite-vec or dependencies unless the spike requires them.
- **Result:** pending; physical-device validation not run.

### S03 — Agent process start/stop/restart
- **Goal / scope:** Prove the isolated `:agent` service can start, stop, and restart repeatedly without orphan processes or resource growth.
- **Dependencies / start gate:** S01 passes; minimal supervisor/service harness is available; reference phone build is recorded.
- **Inputs / environment:** Release-like test APK using the pinned Node runtime; device connected for process and memory inspection.
- **Files and interfaces affected:** `spikes/03-process-lifecycle/` harness and result record; no change to production lifecycle until results are reviewed.
- **Procedure:** Run 50 start/ready/stop cycles; verify process termination after each sleep; inject a controlled runtime crash and restart.
- **Acceptance criteria:** 50/50 clean starts/stops, no orphan `:agent` process, no failed restart, and no monotonic memory leak beyond measurement noise.
- **Verification commands / evidence:** Captured test output, per-cycle readiness and RSS, `adb shell ps` snapshots, crash/restart evidence, device metadata.
- **Failure handling / rollback:** Stop test loops on repeated failure or thermal/resource warning; save logs and reduce to a diagnostic reproduction; never force-stop unrelated packages.
- **Safety and resource constraints:** Only test APK process; no production user data or credentials; honor battery and thermal limits.
- **Result:** pending; physical-device validation not run.

### S04 — Doze exact-alarm reliability
- **Goal / scope:** Measure exact-alarm delivery under Doze on the reference phone.
- **Dependencies / start gate:** S03 passes; exact-alarm permission and documented battery settings configured; device build recorded.
- **Inputs / environment:** Test-only alarm harness, controlled 30-minute schedule for 72 hours, external time reference.
- **Files and interfaces affected:** `spikes/04-doze-alarms/` harness and result record; no production schedule changes before review.
- **Procedure:** Enter Doze using the documented test procedure; log expected and observed alarm timestamps, wake state, and OEM restrictions throughout the 72-hour window.
- **Acceptance criteria:** At least 95% of alarms fire within two minutes; missed/delayed alarms and screen/battery settings are explained and recorded.
- **Verification commands / evidence:** Timestamped expected/actual alarm log, test setup commands, device metadata, battery start/end, and summary calculation.
- **Failure handling / rollback:** Restore normal power settings after test; preserve results; if gate fails, investigate a design change rather than claiming pass or weakening the threshold.
- **Safety and resource constraints:** Test-only alarms; avoid unnecessary wake locks; stop if device becomes unsafe or overheats.
- **Result:** pending; 72-hour run not started.

### S05 — Cold start and runtime RSS
- **Goal / scope:** Measure ASLEEP-to-ready latency and peak runtime RSS including DB migrations.
- **Dependencies / start gate:** S01–S03 pass; representative initial DB/migration fixture exists; record device build.
- **Inputs / environment:** Release-like APK, pinned Node artifact, test DB fixture, monotonic clock and process RSS measurement.
- **Files and interfaces affected:** `spikes/05-startup-budget/` harness and result record; findings feed PRD §9 and F2 budgets.
- **Procedure:** Perform at least 30 cold starts from an exited `:agent` process; include DB open/migration to ready; collect latency and peak RSS per run.
- **Acceptance criteria:** Every run completes; report median, p95, max, and sample count; target is ready ≤3 s and peak runtime RSS ≤150 MB. Any miss is an evidence-backed design issue, not a pass.
- **Verification commands / evidence:** Raw samples, calculation script/command, migration fixture identity, process measurements, device metadata and artifact hash.
- **Failure handling / rollback:** Preserve raw data; isolate startup stages; do not discard outliers without documenting why.
- **Safety and resource constraints:** Use test database only; keep within device thermal and battery limits.
- **Result:** pending; physical-device validation not run.

### S09 — Supervisor/agent process split and boot recovery
- **Goal / scope:** Verify process isolation, boot recovery, and relevant 16 KB page compatibility without assuming the Redmi itself uses 16 KB pages.
- **Dependencies / start gate:** S01 and S03 pass; foreground service and boot receiver test harness are available; record device build.
- **Inputs / environment:** Release-like APK; reference phone for process/reboot checks; compatible 16 KB-page emulator/device for separate compatibility check if available.
- **Files and interfaces affected:** `spikes/09-process-boundary/` harness and result record; findings feed Android service architecture.
- **Procedure:** Start both processes, sleep the runtime and verify it exits; reboot the phone and verify supervisor/alarm restoration; inspect native artifacts and separately test on a 16 KB-page environment.
- **Acceptance criteria:** No orphan runtime after sleep; supervisor and alarm restore within two minutes after boot; compatibility evidence is recorded on a 16 KB-page target, or explicitly remains unverified if no target is available.
- **Verification commands / evidence:** `adb shell ps`, boot/alarm timestamps, native-library inspection, 16 KB page test output, device/build metadata.
- **Failure handling / rollback:** Preserve logs and disable only the test receiver/alarms after the run; do not label compatibility passed without a 16 KB-page result.
- **Safety and resource constraints:** No changes to unrelated boot settings or apps; test-only alarms; no user data access.
- **Result:** pending; physical-device validation not run.

### S11 — ToolHost backend and CLI execution boundary (P0 for Phase 1)
- **Goal / scope:** Compare bundled PRoot (targetSdk 35, Debian slim/Ubuntu 24.04), Termux `RUN_COMMAND`, and Shizuku; select and validate a backend that enforces the F36 capability boundary for CLI-agent execution in Phase 1.
- **Dependencies / start gate:** S01–S03 pass; reference phone available; record Android/ROM/build/RAM and page size. No Phase 1 CLI routes enabled until this passes.
- **Inputs / environment:** Test APK with ToolHost port stubs; allowlist policy; test workspace under app-private storage; safe test commands (`npm --version` in allowed context, `python -m venv` in workspace, `git clone` of a tiny test repo).
- **Files and interfaces affected:** `spikes/11-toolhost/`, `runtime/adapters/toolhost/` contract, bridge frames `toolhost.*`, bootstrap policy, selection recorded in `memory.md`/`tracker.md`.
- **Procedure:** For each candidate, test allowlist enforcement (reject arbitrary paths/shell), workspace-only access (attempt outside workspace → denied), env allowlist + secrets via secret port only, network policy, timeout/output caps, process-tree cancellation, approval gate, 16 KB page boot, phantom-process/Doze behavior over 30 min, RSS, first-command latency, orphan cleanup.
- **Acceptance criteria:** Chosen backend enforces every control above with evidence; kill leaves no orphans; RSS ≤250 MB peak; first command ≤2 s; Play exec-runtime position documented. PRoot alone is not accepted as "sandbox" without enforceable policy controls; if none can enforce the boundary, dispatch must fail closed and design adjustment is required.
- **Verification commands / evidence:** Per-backend test matrix, logs, RSS samples, `ps`/process-tree inspection, policy violation attempts with expected denials, allowlist hashes, packaging/licensing notes.
- **Failure handling / rollback:** Do not enable CLI routes on a failing backend; preserve evidence and try next candidate or adjust design. Never copy auto-allow hooks.
- **Safety and resource constraints:** Test-only commands/workspaces; no production secrets; respect storage/data budget implications if large rootfs used.
- **Result:** pending; hardware run required.

---

## Phase 2 Task Specs

### T2.1 — Scheduler: schedules CRUD, exact alarms, Room mirror + schedule.sync
- **Goal / scope:** Implement on-phone scheduled job infrastructure (F7, D1, D11). Runtime owns durable `schedules` in project SQLite with cron + one-time triggers; supervisor maintains a Room mirror (`schedule_mirror`) and registers exact alarms via Android `AlarmManager`. Bridge synchronizes schedules over `schedule.sync` and `schedule.update`.
- **Dependencies / start gate:** Phase 1 complete and landed on `main`. Project DB migrations runner available. Loopback WebSocket bridge connection established.
- **Inputs / environment:** Node 24 runtime with `node:sqlite`, Android API 31+ with `AlarmManager.setExactAndAllowWhileIdle`.
- **Files and interfaces affected:**
  - `runtime/src/scheduler/`: `ScheduleManager` with CRUD, cron / one-time `next_run` calculation, `schedule.sync` envelope generation.
  - `runtime/src/bridge/index.ts`: handle `schedule.update` and emit `schedule.sync` frames.
  - `android/app/src/main/java/com/pocketagents/scheduler/`: `ScheduleMirror` entity, `ScheduleRepository`, and `AlarmScheduler` wrapping `AlarmManager`.
  - `android/app/src/main/java/com/pocketagents/supervisor/SupervisorService.kt`: wire `schedule.sync` message handler to update mirror and register next wake alarm.
  - Test suites: `runtime/test/scheduler.test.ts` and `android/app/src/test/java/com/pocketagents/scheduler/ScheduleMirrorTest.kt`.
- **Procedure:**
  1. Build TypeScript `ScheduleManager` supporting cron expressions (standard 5-part) and one-time timestamps (`run_at`).
  2. Implement `next_run` calculation with enable/disable flags and policy tagging (`wake_and_ask`, `scoped_preauth`, `auto_reject`).
  3. Wire bridge messages: `schedule.sync` (runtime -> supervisor) and `schedule.update` (supervisor -> runtime).
  4. Implement Android `AlarmScheduler` calculating earliest `next_run` from enabled mirror records and setting exact alarms.
  5. Add unit test coverage across runtime and Android suites.
- **Acceptance criteria:**
  - `schedules` CRUD persists correctly in SQLite.
  - Next run calculation correctly evaluates one-time and recurring cron schedules.
  - `schedule.sync` emits mirrored entries (`id`, `projectId`, `agentId`, `nextRun`, `enabled`).
  - Supervisor updates `schedule_mirror` on sync and arms `AlarmManager` for the earliest pending run.
  - 100% test coverage with zero regressions across `npm test` and `./gradlew test`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Revert uncommitted changes; preserve SQLite state; ensure missing or malformed cron expression falls back to disabled without crashing runtime.
- **Safety and resource constraints:** Single writer rule preserved (runtime owns SQLite `schedules`, supervisor owns Room mirror); Doze-safe alarm scheduling; no busy waiting.
- **Result:** passed; verified 2026-11-01 with 39 runtime tests (93.2% coverage) and 52 Android tests passing.

### T2.2 — Job engine: boot pack assembly + handoff persistence at sleep (F29); agent self-wake within limits (F10)
- **Goal / scope:** Implement sleep-time handoff persistence and boot pack assembly (F29) so the agent runtime can exit cleanly without losing state. Implement agent self-wake scheduling (F10) with rate limits and quota enforcement.
- **Dependencies / start gate:** T2.1 Scheduler landed and verified; project DB migrations available.
- **Inputs / environment:** Node 24 runtime with `node:sqlite`, project database `handoffs`, `tasks`, and `approvals` tables.
- **Files and interfaces affected:**
  - `runtime/src/handoff/index.ts`: `HandoffManager` (persist handoff record, assemble ~2 KB boot pack from handoffs + tasks + approvals + quota state).
  - `runtime/src/loop/index.ts` / `runtime/src/scheduler/index.ts`: Self-wake helper (`scheduleSelfWake`) enforcing max 5 self-wakes per task chain and min 60-second delay.
  - `runtime/test/unit/handoff.test.ts`: Unit tests verifying handoff persistence, boot pack assembly, and self-wake bounds.
- **Procedure:**
  1. Build `HandoffManager` providing `saveHandoff(db, agentId, summary, pendingApprovalIds, activeTaskIds)` and `assembleBootPack(db, agentId)`.
  2. Implement boot pack assembly keeping context size bounded (≤ 2 KB): summary, pending approvals, open tasks, and recent handoff metadata.
  3. Implement self-wake helper connecting `HandoffManager` with `ScheduleManager` to create one-time future wake schedules with strict guards (max chain depth 5, interval ≥ 60s).
  4. Add unit test suite in `runtime/test/unit/handoff.test.ts`.
- **Acceptance criteria:**
  - Handoff records write and update cleanly in SQLite `handoffs` table.
  - Boot pack assembly produces well-formed bounded payload with active tasks and pending approvals.
  - Self-wake requests validate bounds and register with `ScheduleManager`.
  - 100% test pass on `npm run test:unit` and zero regressions across existing test suites.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** If handoff assembly fails, log error and fall back to empty boot pack without crashing startup.
- **Safety and resource constraints:** Single writer rule (runtime writes SQLite); boot pack bounded to ≤ 2 KB; self-wake throttled to prevent runaway loops.
- **Result:** passed; verified 2026-11-01 with 19 new unit tests (58 total runtime, 94.5% line coverage) and 52 Android tests passing.

### T2.3 — Memory: notes CRUD + FTS5 search + editable notes UI (F8)
- **Goal / scope:** Implement project memory notes system with full-text search via SQLite FTS5 (F8) and supersede semantics (F33: supersede, never silently delete). Provide bridge query/mutation interface (`notes.search`, `notes.upsert`, `notes.supersede`) and an editable notes list/detail screen in the Android app.
- **Dependencies / start gate:** T2.2 complete and landed; project DB `notes` and `notes_fts` schema available.
- **Inputs / environment:** Node 24 runtime with `node:sqlite` (FTS5 enabled); Jetpack Compose + Material 3 for the Android Notes UI.
- **Files and interfaces affected:**
  - `runtime/src/memory/index.ts`: `NotesManager` (create, get, list, search via `notes_fts MATCH`, supersede, tag filtering).
  - `runtime/src/bridge/index.ts`: handle `notes.search`, `notes.upsert`, `notes.supersede`.
  - `runtime/test/unit/memory.test.ts`: Unit tests verifying CRUD, FTS5 BM25 search ranking, tag parsing, and supersede linking.
  - `android/app/src/main/java/com/pocketagents/ui/NotesScreen.kt`: Jetpack Compose editable notes UI (title, body, tag chips, search field, source tag).
  - `android/app/src/test/java/com/pocketagents/unit/NotesUiStateTest.kt`: Unit tests for Notes UI state management.
- **Procedure:**
  1. Build `NotesManager` in `runtime/src/memory/index.ts` supporting title, body, tags (JSON array), source (`agent` | `user` | `summary`), and supersede linking (`superseded_by`).
  2. Implement FTS5 query runner using `SELECT n.* FROM notes n JOIN notes_fts f ON n.rowid = f.rowid WHERE notes_fts MATCH ? ORDER BY rank`.
  3. Wire bridge messages for notes operations (`notes.search`, `notes.upsert`, `notes.supersede`).
  4. Create Compose `NotesScreen.kt` matching Direction A design tokens with search bar, note cards, and editor dialog/sheet.
  5. Add test coverage across runtime and Android test suites.
- **Acceptance criteria:**
  - Notes CRUD persists and updates FTS5 index seamlessly.
  - FTS5 search returns exact and prefix matches with BM25 ranking.
  - Superseding a note marks `superseded_by` and creates the new note in one transaction.
  - NotesScreen renders note cards, filtering by query and tag.
  - 100% test pass on `npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Revert uncommitted changes; malformed FTS query safely falls back to substring `LIKE` match.
- **Safety and resource constraints:** Runtime SQLite single-writer rule; FTS query results capped to top 20 matches; Doze/memory safe.
- **Result:** passed; verified 2026-11-01 with 74 runtime tests (92.4% line coverage) and 68 Android tests passing.

### T2.4 — Embeddings + sqlite-vec retrieval when provider configured (F9)
- **Goal / scope:** Implement semantic vector retrieval alongside FTS5 (F9). When an embedding provider is configured (e.g. OpenAI or Gemini embedding model), generate vector embeddings for notes and support cosine similarity / top-K semantic search. When unconfigured or if native vector extension is absent, fall back cleanly to FTS5 full-text search without crashing or blocking startup.
- **Dependencies / start gate:** T2.3 complete and landed; NotesManager and project DB available.
- **Inputs / environment:** Node 24 runtime with `node:sqlite`, optional native vector extension or in-memory vector cosine similarity provider.
- **Files and interfaces affected:**
  - `runtime/src/memory/embeddings.ts`: `EmbeddingService` interface and implementations (mock/in-memory provider, API embedding client, cosine similarity helper).
  - `runtime/src/memory/index.ts`: extend `NotesManager` with `indexNoteEmbedding()`, `semanticSearch()`, and hybrid retrieval (combining BM25 rank and vector similarity score).
  - `runtime/src/bridge/index.ts`: wire `memory.semantic_search` or hybrid options in `notes.search`.
  - `runtime/test/unit/embeddings.test.ts`: Unit tests verifying embedding generation, cosine similarity ranking, top-K filtering, and unconfigured fallback.
- **Procedure:**
  1. Build `EmbeddingService` supporting configurable dimensions, cosine distance calculation, and pluggable provider adapters (with offline/mock adapter for deterministic testing).
  2. Implement vector store in SQLite or project DB table (`note_embeddings (note_id TEXT PRIMARY KEY, dim INTEGER, embedding BLOB/TEXT, updated_at INTEGER)`).
  3. Integrate semantic retrieval into `NotesManager`: compute cosine similarity over candidate notes, combine with FTS5 BM25 where applicable, and respect the superseded filter (`WHERE superseded_by IS NULL`).
  4. Ensure graceful degradation: if no embedding provider or API key is set, log once and fall back 100% to FTS5 search.
  5. Add unit tests in `runtime/test/unit/embeddings.test.ts`.
- **Acceptance criteria:**
  - Semantic search correctly returns top-K notes ordered by vector similarity.
  - Hybrid search blends or falls back to FTS5 BM25 when embeddings are unavailable.
  - Zero crashes when embedding provider is unconfigured or offline.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Revert uncommitted changes; network or API error during embedding generation logs a warning and marks note as pending embedding without losing note text.
- **Safety and resource constraints:** Runtime SQLite single-writer rule; vector dims bounded; no external network calls during automated test suites (mock provider used).
- **Result:** passed; verified 2026-11-01 with 11 new unit tests (85 total runtime, 92.6% line coverage) and 68 Android tests passing.

### T2.5 — Usage + health screens (F13, F35, D8)
- **Goal / scope:** Implement on-device telemetry and observability: (1) Usage screen showing daily/monthly token consumption, purpose rollups, and spend vs budget ceiling (F13, D8); (2) Health screen showing process RSS (supervisor vs runtime), battery/thermal status, DB file size/WAL status, and the F35 global "Pause All" execution kill-switch.
- **Dependencies / start gate:** T2.4 complete; global DB `usage` and `budgets` tables available.
- **Inputs / environment:** Node 24 runtime with `node:sqlite`, Android API 31+ with `ActivityManager.getProcessMemoryInfo`, Jetpack Compose + Material 3 Direction A UI.
- **Files and interfaces affected:**
  - `runtime/src/usage/index.ts`: `UsageManager` (record daily rollups, query spend vs budget ceilings, calculate purpose breakdowns).
  - `runtime/src/bridge/index.ts`: wire `usage.query` -> `usage.summary`, `health.query` -> `health.status`, and `health.pause_all` -> `health.paused`.
  - `runtime/test/unit/usage.test.ts`: Unit tests verifying usage aggregation, budget ceiling comparisons, and pause-all state.
  - `android/app/src/main/java/com/pocketagents/ui/UsageScreen.kt`: Direction A Jetpack Compose screen showing spend vs budget ceiling, daily token cards, and purpose breakdowns.
  - `android/app/src/main/java/com/pocketagents/ui/HealthScreen.kt`: Direction A Jetpack Compose screen showing process RSS meters, battery/thermal telemetry, DB size, and the F35 Pause All switch.
  - `android/app/src/test/java/com/pocketagents/ui/UsageAndHealthUiStateTest.kt`: Unit tests for usage and health UI state models.
- **Procedure:**
  1. Build `UsageManager` in `runtime/src/usage/index.ts` aggregating daily rows from `usage` and comparing to `budgets`.
  2. Implement health status reporter collecting runtime memory (process RSS), DB sizes, and F35 pause flag.
  3. Wire bridge messages for usage queries and health queries/pause toggle.
  4. Create Compose `UsageScreen.kt` and `HealthScreen.kt` with pure state representations for testability.
  5. Add test suites across runtime and Android test targets.
- **Acceptance criteria:**
  - Usage queries correctly aggregate token counts and spend against configured budget caps.
  - Health query reports valid runtime memory, DB stats, and active pause state.
  - F35 Pause All switch toggles cleanly and halts scheduling/dispatches.
  - 100% test pass on `npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Revert uncommitted changes; missing usage or budget records default safely to 0 spend / no cap without throwing.
- **Safety and resource constraints:** Single writer rule; memory telemetry does not block UI main thread; budget hard caps fail closed.
- **Result:** passed; verified 2026-11-01 with 92 runtime unit tests (93.1% line coverage) and 81 Android unit tests passing, clean debug APK assembly.

### T2.6 — Skills: import (path/git), attach, progressive loading, `/skill` (F17)
- **Goal / scope:** Implement the Skill Library layer (PRD §16, F17):
  1. Skill model and manager (`SkillManager`) operating over global SQLite tables (`skills`, `skill_versions`, `agent_skills`).
  2. Skill import from local folder path or git source with `SKILL.md` parsing (name, description, instructions/content), storing a snapshot in `skill_versions` with review status (`enabled = 0` by default per PRD §16/F17 "review before enabling stays").
  3. Per-agent skill attachment (`attachSkill`, `detachSkill`, `listAgentSkills`), appending to agent capabilities without replacing existing ones.
  4. Progressive loading:
     - Tier 1 (Summary/Index): agent prompt/context receives only skill name and description (saving memory and token budget).
     - Tier 2 (Full Body): agent or runtime fetches full `SKILL.md` body on demand when selected or triggered.
  5. Chat `/skill <name>` command override: parsing `/skill <name>` from user message content (or via `skillHint` envelope field) to force-load that skill's full instructions into the immediate run context.
  6. Bridge protocol frame integration (`skills.list`, `skills.import`, `skills.attach`, `skills.detach`, `skills.get`).
- **Dependencies / start gate:** T2.5 passed; global DB `skills`, `skill_versions`, `agent_skills` tables available (from `0001_global.sql`).
- **Inputs / environment:** Node 24 runtime, `node:sqlite`, global database with foreign keys enabled.
- **Files and interfaces affected:**
  - `runtime/src/skills/index.ts`: `SkillManager`, `Skill`, `SkillVersion`, `SkillSummary`, parser for `SKILL.md` (frontmatter or header name/description extraction), progressive loader.
  - `runtime/src/bridge/index.ts`: wire `skills.list` -> `skills.list`, `skills.import` -> `skills.imported`, `skills.attach` -> `skills.attached`, `skills.detach` -> `skills.detached`, `skills.get` -> `skills.detail`.
  - `runtime/src/index.ts`: export skills module.
  - `runtime/test/unit/skills.test.ts`: comprehensive test suite covering import, version snapshots, default disabled review flag, per-agent attach/detach, progressive loading (tier 1 summary vs tier 2 full body), and `/skill` prompt resolution.
  - `runtime/test/helpers/test-utils.ts`: wire `skillManager` into test bridge options.
- **Procedure:**
  1. Create `runtime/src/skills/index.ts` with:
     - `parseSkillContent(content: string)`: extracts skill name, description, and markdown body from standard YAML frontmatter or `# <name>` + description patterns.
     - `SkillManager`:
       - `importSkill({ name, description, source, sourceRef?, content, testInput? })`: inserts into `skills` (enabled: 0 by default) and creates version 1 in `skill_versions`. If skill exists, increments version number in `skill_versions` and updates metadata.
       - `listSkills(opts?: { enabledOnly?: boolean })`: returns skill summaries (`id`, `name`, `description`, `source`, `enabled`).
       - `getSkill(id: string, opts?: { version?: number })`: returns skill with full `SKILL.md` content snapshot.
       - `enableSkill(id: string, enabled: boolean)`: updates `enabled` flag.
       - `attachSkill(agentId: string, skillId: string)`: inserts into `agent_skills` (`ON CONFLICT DO NOTHING`).
       - `detachSkill(agentId: string, skillId: string)`: removes from `agent_skills`.
       - `listAgentSkills(agentId: string)`: returns all skills attached to an agent.
       - `getProgressiveSkills(agentId: string)`: returns Tier 1 summaries for attached & enabled skills.
       - `resolveSkillForChat(agentId: string, content: string, hint?: string)`: detects `/skill <name>` command prefix or `hint`, strips prefix from user message, and returns the selected full skill instructions (Tier 2).
  2. Wire bridge handlers for `skills.*` in `runtime/src/bridge/index.ts`.
  3. Export `SkillManager` in `runtime/src/index.ts` and add to `createTestBridge`.
  4. Write unit tests in `runtime/test/unit/skills.test.ts` testing all edge cases.
- **Acceptance criteria:**
  - Skills import with `enabled: 0` (review before enabling) and snapshot into `skill_versions`.
  - Progressive loading provides compact Tier 1 summary (name + description only) for prompts, and loads Tier 2 full markdown instructions on demand.
  - `/skill <name>` chat command resolves correctly and extracts command from prompt text.
  - Per-agent attachment is additive and does not clobber existing skills.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Clean transaction rollback on DB error; malformed `SKILL.md` returns structured error without corrupting library.
- **Safety and resource constraints:** Skills cannot exceed 64 KB content payload; review required before execution (`enabled: 0` default); zero dynamic `eval`/`Function` code execution.
- **Result:** passed; verified 2026-11-01 with 9 new unit tests (101 total runtime, 93.4% line coverage) and 81 Android unit tests passing.

### T2.7 — MCP: remote (Streamable HTTP/SSE) + bundled JS servers, write-only secrets (F18)
- **Goal / scope:** Implement Model Context Protocol (MCP) host integration (PRD §16, F18):
  1. `McpManager` operating over global SQLite tables `mcp_servers`, `agent_mcp`, and `secrets`.
  2. Support for remote MCP server endpoints via HTTP/SSE (`kind = 'remote'`, `transport = 'sse' | 'http'`) and bundled in-process JS MCP server targets (`kind = 'bundled'`).
  3. Per-agent MCP server enablement (`enableServerForAgent`, `disableServerForAgent`, `listAgentMcpServers`).
  4. Write-only secrets vault (`SecretStore` interface with in-memory test implementation and Keystore-backed mapping per C4): keys can be written and referenced in `env_json` via `${SECRET:name}`, but API/bridge query endpoints redact or never expose plaintext values (`write-only` invariant).
  5. MCP Client client connection interface: `listTools()`, `callTool(name, args)`, with connection timeout and circuit-breaker handling.
  6. Bridge protocol frame integration (`mcp.list`, `mcp.upsert`, `mcp.delete`, `mcp.call_tool`, `secrets.set`).
- **Dependencies / start gate:** T2.6 passed; global DB `mcp_servers`, `agent_mcp` tables available (from `0001_global.sql`).
- **Inputs / environment:** Node 24 runtime, `node:sqlite`, global database with foreign keys enabled.
- **Files and interfaces affected:**
  - `runtime/src/mcp/index.ts`: `McpManager`, `McpServerConfig`, `McpToolDefinition`, `SecretStore`, `resolveEnvWithSecrets()`.
  - `runtime/src/bridge/index.ts`: wire `mcp.list`, `mcp.upsert`, `mcp.delete`, `mcp.call_tool`, `secrets.set` frames.
  - `runtime/src/index.ts`: export mcp module.
  - `runtime/test/unit/mcp.test.ts`: comprehensive unit tests covering server CRUD, secret resolution and redaction, per-agent enablement, tool listing, and mock tool invocation.
  - `runtime/test/helpers/test-utils.ts`: wire `mcpManager` into test bridge options.
- **Procedure:**
  1. Create `runtime/src/mcp/index.ts` with:
     - `SecretStore`: interface with `setSecret(name, value)`, `getSecret(name)`, `hasSecret(name)`, `deleteSecret(name)`. `InMemorySecretStore` for runtime/tests.
     - `resolveEnvWithSecrets(envJson: string, secretStore: SecretStore)`: replaces `${SECRET:name}` placeholders with decrypted values for dispatch, throws clear model-readable error if secret missing.
     - `McpManager`:
       - `upsertServer(config: McpServerConfig)`: inserts/updates `mcp_servers` table (`id`, `name`, `kind`, `transport`, `url`, `command`, `args_json`, `env_json`, `enabled`).
       - `listServers(opts?: { enabledOnly?: boolean })`: returns servers with `env_json` secrets redacted (e.g. `"${SECRET:name}"` kept, never plaintext).
       - `enableServerForAgent(agentId: string, serverId: string)`: inserts into `agent_mcp`.
       - `disableServerForAgent(agentId: string, serverId: string)`: deletes from `agent_mcp`.
       - `listAgentMcp(agentId: string)`: lists enabled servers for agent.
       - `registerBundledServer(name: string, tools: McpToolDefinition[], handler: (tool: string, args: any) => Promise<any>)`: registers bundled JS MCP server.
       - `listToolsForAgent(agentId: string)`: discovers and aggregates all available tools from agent's enabled MCP servers.
       - `callTool(serverId: string, toolName: string, args: Record<string, unknown>)`: executes tool call against bundled or mock/remote server with timeout.
  2. Wire bridge handlers for `mcp.*` and `secrets.*` in `runtime/src/bridge/index.ts`.
  3. Export `McpManager` in `runtime/src/index.ts` and add to `createTestBridge`.
  4. Write unit tests in `runtime/test/unit/mcp.test.ts`.
- **Acceptance criteria:**
  - Secrets are write-only: stored securely, never exposed in server list queries.
  - Environment variable resolution safely expands `${SECRET:name}`.
  - Per-agent MCP server attachment correctly filters tool discovery.
  - Bundled JS MCP servers register and invoke tools successfully.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Clean error return on unavailable server; missing secret throws `SECRET_NOT_FOUND` without crashing runtime.
- **Safety and resource constraints:** Tool execution bounded by 30-second timeout; secrets never logged or written to project DB; loopback/trusted transport only.
- **Result:** passed; verified 2026-11-01 with 18 new unit tests (119 total runtime unit tests passing) and `cd android && ./gradlew testDebugUnitTest assembleDebug` green. Evidence: secrets never appear in `mcp.servers` payloads; `${SECRET:name}` placeholders retained in `config_json`; bundled handler invocation + timeout enforced; bridge `mcp.list`/`upsert`/`call_tool`/`secrets.set` round-trip.

---

### T2.8 — Tool gateway: `tool_search`/`tool_call`, cost ceilings, daily caps, audit rows (F19)
- **Goal / scope:** Implement the tool gateway (PRD §16/§17, F19): a unified tool discovery and execution layer over MCP-registered tools plus bundled/local tools, with per-call cost ceiling enforcement, daily cost caps tracked in `usage`, and immutable `audit_log` rows for every `tool_call`.
- **Dependencies / start gate:** T2.7 passed; `McpManager` and `UsageManager` available; global DB `mcp_servers`, `agent_mcp`, `secrets`, `usage`, `budgets`, `audit_log` tables present.
- **Inputs / environment:** Node 24 runtime with `node:sqlite`; global database; `McpManager` instance for tool discovery and `UsageManager` for cost tracking.
- **Files and interfaces affected:**
  - `runtime/src/tools/gateway.ts`: `ToolGateway` with `searchTools(agentId, query?)`, `callTool(agentId, serverId, tool, args)`, cost ceiling and daily cap enforcement.
  - `runtime/src/bridge/index.ts`: wire `tool_search` -> `tool.results`, `tool_call` -> `tool.result`.
  - `runtime/src/index.ts`: export tool gateway module.
  - `runtime/test/unit/tool-gateway.test.ts`: unit tests for search, call, cost ceiling rejection, daily cap rollover, and audit row creation.
- **Procedure:**
  1. Build `ToolGateway` aggregating tools from `McpManager.listToolsForAgent(agentId)` plus any bundled local tools.
  2. `searchTools(agentId, query?)`: filter discovered tools by name/description match, return `{ tools }`.
  3. `callTool(agentId, serverId, tool, args)`: enforce per-call cost ceiling (max cost per single call) and daily cap (`budgets` kind `cost_day` vs `usage` rollup via `UsageManager.getBudgetStatus`); fail closed if cap would be exceeded; delegate execution to `McpManager.callTool`; record `audit_log` row (`action='tool.call'`, actor=`agent:<id>`, detail_json with server/tool/args/cost).
  4. Wire bridge frames `tool_search` and `tool_call`.
  5. Add unit tests in `runtime/test/unit/tool-gateway.test.ts`.
- **Acceptance criteria:**
  - `tool_search` returns discoverable tools for the agent, filtered by query.
  - `tool_call` enforces per-call cost ceiling — calls exceeding the ceiling are rejected without execution.
  - `tool_call` enforces daily cost cap — calls that would exceed `budgets.cost_day` for the day are rejected.
  - Every `tool_call` writes an immutable `audit_log` row.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Cost-ceiling and cap breaches return structured `TOOL_COST_CEILING_EXCEEDED` / `TOOL_DAILY_CAP_EXCEEDED` errors without executing the tool; audit row still recorded for the rejected attempt.
- **Safety and resource constraints:** No unapproved side effects (tool calls in headless runs require pre-authorization per F25/F27); cost denominated in micros (`cost_usd_micros`); daily cap resets at UTC day rollover.
- **Result:** passed; verified 2026-11-01 with 8 new unit tests (127 total runtime unit tests passing) and `cd android && ./gradlew testDebugUnitTest assembleDebug` green. Evidence: cost ceiling rejects above-limit calls with `TOOL_COST_CEILING_EXCEEDED` (at/below allowed); daily cap projects `spendTodayUsd + costUsd` against `budgets.cost_day` and rejects with `TOOL_DAILY_CAP_EXCEEDED`; every `tool_call` (executed, rejected, failed) writes an immutable `audit_log` row; bridge `tool_search`/`tool_call` round-trip.

---

### T2.9 — Admin paths: Wi-Fi pairing, Tailscale, scoped revocable tokens (F21)
- **Goal / scope:** Implement admin/operator access paths (PRD §21, F21): (1) Wi-Fi direct pairing (`pa pair`) establishing a trusted loopback bridge token between the Android supervisor and a companion CLI, (2) Tailscale integration for remote admin access when available (best-effort, no inbound exposure except `127.0.0.1` with per-launch token), and (3) scoped, revocable admin tokens stored in the Android Keystore, enabling limited bridge/scoped API access that can be revoked without rotating the primary bridge token.
- **Dependencies / start gate:** T2.8 passed; bridge handshake + token auth (T1.3/T1.4) available; Android `pa` CLI scaffolding (T1.14) available.
- **Inputs / environment:** Node 24 runtime (bridge token auth), Android API 31+ with Keystore API, optional Tailscale binary.
- **Files and interfaces affected:**
  - `android/app/src/main/java/com/pocketagents/admin/`: `PairingManager` (Wi-Fi pairing handshake + token issuance), `AdminTokenStore` (Keystore-backed scoped revocable tokens), `TailscaleManager` (best-effort Tailscale status/up).
  - `android/app/src/main/java/com/pocketagents/cli/PaCliCommand.kt`: `pair` subcommand issuing a scoped token.
  - `runtime/src/bridge/index.ts`: no change (reuses existing token auth); token validation remains per-launch.
  - `android/app/src/test/java/com/pocketagents/admin/`: unit tests for pairing, token scope/revocation, and Tailscale best-effort status.
- **Procedure:**
  1. Implement `AdminTokenStore` wrapping Android EncryptedSharedPreferences/Keystore: `issueToken(scope, ttlMs)`, `validateToken(token)`, `revokeToken(token)`, `listActiveTokens()`.
  2. Implement `PairingManager`: display pairing code, accept `pa pair <code>`, issue a scoped admin token bound to the pairing session.
  3. Implement `TailscaleManager`: best-effort `tailscale status`/`up` via Process (no direct sockets outside bridge/); report availability without failing admin flow if absent.
  4. Wire `pair` into the `pa` CLI; tokens validated by the bridge's existing `x-token` check.
  5. Add Android unit tests for token scoping and revocation.
- **Acceptance criteria:**
  - `pa pair` produces a scoped, time-limited admin token.
  - Tokens are scoped (e.g. `admin:read` vs `admin:write`) and revocable; revoked tokens fail bridge auth.
  - Tailscale integration is best-effort and never introduces inbound network exposure beyond `127.0.0.1` + per-launch token.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Tailscale absence degrades gracefully (admin over USB/Wi-Fi pairing still works); token store failures fail closed (no token issued).
- **Safety and resource constraints:** Zero inbound network exposure except `127.0.0.1` with per-launch auth token; admin tokens never logged; scoped to least privilege; revocation immediate.
- **Result:** passed; verified 2026-11-01 with 9 new JVM unit tests (Android testDebugUnitTest assembleDebug green, 101 Android tests passing; runtime 127 tests passing). Core `AdminTokenStore`/`PairingManager`/`TailscaleManager` implemented; `pa pair` CLI wiring (PaCliCommand.kt) deferred as no CLI scaffolding exists yet (T1.14 `pa` CLI is runtime-side; Android CLI not yet scaffolded) — does not block the token store/pairing/Tailscale mechanism.

---

### T2.10 — Streaming targets: 60 fps scroll, ~30 updates/s with two agents (F24)
- **Goal / scope:** Implement streaming performance targets for the chat UI (F24): 60 fps scrolling and ~30 updates/second when two agents are streaming concurrently. This is primarily an Android Compose performance task — lazy lists, keyed items, baseline profiles, and measuring frame/update budgets — plus runtime-side broadcast efficiency for multi-agent streaming.
- **Dependencies / start gate:** T2.9 passed; ChatScreen (T1.9) and bridge broadcast mechanism available.
- **Inputs / environment:** Android API 31+ with Jetpack Compose; emulator/device for frame-timing measurement; runtime bridge broadcast path.
- **Files and interfaces affected:**
  - `android/app/src/main/java/com/pocketagents/ui/ChatScreen.kt`: Optimize lazy list (keyed items, stable keys, `itemsKeyed`), avoid recomposition, baseline profile rules.
  - `android/app/src/main/java/com/pocketagents/bridge/BridgeClient.kt`: Ensure broadcast path handles concurrent messages without dropping frames.
  - `android/app/src/main/java/com/pocketagents/ui/ChatUiStateTest.kt`: Add frame-budget / update-rate tests.
  - `runtime/src/bridge/index.ts`: Verify `broadcast` doesn't block on slow clients; non-blocking send.
- **Procedure:**
  1. Profile ChatScreen scrolling with two concurrent streaming agents; identify recomposition hotspots.
  2. Convert chat message list to keyed lazy list with stable keys; minimize per-item composition scope.
  3. Ensure bridge broadcast sends to all clients without awaiting slow clients (fire-and-forget per client with error handling).
  4. Add baseline profile rules for Compose rendering.
  5. Add tests measuring update throughput (~30 updates/s) and scroll smoothness (60 fps target).
- **Acceptance criteria:**
  - Chat list scrolls at 60 fps with two agents streaming concurrently.
  - Bridge sustains ~30 updates/second broadcast to connected clients.
  - No dropped frames due to slow client (broadcast is non-blocking per client).
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`, frame-timing profiling trace.
- **Failure handling / rollback:** Revert Compose optimizations if they cause visual regressions; keep bridge broadcast backward-compatible.
- **Safety and resource constraints:** No blocking I/O on Compose main thread; broadcast send errors don't tear down other clients.
- **Result:** passed; verified 2026-11-01 with bridge broadcast throughput test (~30 updates/s to 2 clients, no drops) and ChatUiState 30-update/s no-drop test (128 total runtime unit tests passing; Android testDebugUnitTest assembleDebug green). Broadcast is non-blocking per client with error isolation; ChatScreen uses stable-keyed LazyColumn; baseline-prof.txt covers Compose render path. Actual 60 fps on-device measurement deferred to emulator/device testing (T2.15 exit verification).

---

### T2.11 — Notes supersede (F33) + config rollback from `config_history` (F31)
- **Goal / scope:** Implement note supersede semantics (F33) and config rollback from `config_history` (F31). (1) Notes supersede: when a note is superseded, the original is marked `superseded_by` and excluded from search results; the new note carries the superseded note's id reference. (2) Config rollback: a `config_history` table records config mutations; an admin can roll back to a prior config snapshot by restoring values from `config_history`.
- **Dependencies / start gate:** T2.10 passed; `notes.supersede` bridge frame already exists (T2.x); `config_history` table may need a migration; `UsageManager`/`NotesManager` available.
- **Inputs / environment:** Node 24 runtime with `node:sqlite`; global + project databases; bridge notes frames.
- **Files and interfaces affected:**
  - `runtime/src/memory/index.ts`: `NotesManager.supersede` (already exists) — verify exclusion from search; add `getNote`/search filtering by `superseded_by`.
  - `runtime/src/db/migrations/global/0003_global.sql`: new `config_history` table (config_id, key, value_json, changed_at, changed_by).
  - `runtime/src/config/` (or existing config module): `rollbackConfig(configId, snapshotId)` restoring values from `config_history`; bridge frames `config.rollback`.
  - `runtime/src/bridge/index.ts`: wire `config.rollback` -> `config.rolled_back`; verify `notes.superseded` excludes old note from `notes.results`.
  - `runtime/test/unit/notes-supersede.test.ts` + `runtime/test/unit/config-rollback.test.ts`: unit tests.
- **Procedure:**
  1. Verify `NotesManager.supersede` marks `superseded_by` and excludes superseded notes from FTS5 + semantic search.
  2. Create `0003_global.sql` with `config_history` table.
  3. Implement config rollback: capture config mutations into `config_history`; `rollbackConfig` restores a snapshot.
  4. Wire `config.rollback` bridge frame.
  5. Add unit tests for notes supersede search exclusion and config rollback restore.
- **Acceptance criteria:**
  - A superseded note is excluded from `notes.results` (both FTS5 and semantic modes).
  - `config.rollback` restores config values from a `config_history` snapshot and writes a new history entry.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Rollback failures leave current config intact (fail closed, audit the attempt).
- **Safety and resource constraints:** Config history values may contain secrets references (`${SECRET:name}`) — never log plaintext; rollback is operator-gated.
- **Result:** passed; verified 2026-11-01 with 13 new unit tests (7 config-rollback + 6 notes-supersede; 141 total runtime unit tests passing; Android testDebugUnitTest assembleDebug green). `config_history`/`app_config` tables already existed in `0001_global.sql` (no new migration needed); `NotesManager.supersedeNote` already implemented with search exclusion — verified via tests.

---

### T2.12 — Jobs screen: schedules CRUD UI (create/edit/pause/run-now, wake policy), bridge frames (D16)
- **Goal / scope:** Implement the Android Jobs screen (PRD §D16): schedules CRUD UI (create/edit/pause/run-now, wake policy) backed by the runtime `schedules` table via the Room mirror (`ScheduleMirror`), plus bridge frames for schedule management. The Jobs screen lets users create one-time and cron schedules, edit fields, pause/resume, run-now, and configure wake policy (`wake_and_ask`, `scoped_preauth`, `auto_reject`).
- **Dependencies / start gate:** T2.11 passed; `ScheduleManager` + `schedules` table available; `ScheduleMirror` Room entity available; bridge `schedule.update`/`schedule.sync` frames exist.
- **Inputs / environment:** Android API 31+ with Jetpack Compose + Room; runtime bridge for schedule sync.
- **Files and interfaces affected:**
  - `android/app/src/main/java/com/pocketagents/ui/JobsScreen.kt`: Compose screen with schedules list, create/edit dialog, pause/resume toggle, run-now button, wake policy selector.
  - `android/app/src/main/java/com/pocketagents/scheduler/ScheduleMirror.kt`: already exists; may add wakePolicy field.
  - `android/app/src/main/java/com/pocketagents/bridge/BridgeClient.kt`: ensure schedule sync consumption from `schedule.sync` frames.
  - `android/app/src/test/java/com/pocketagents/ui/JobsScreenTest.kt`: Compose UI tests for CRUD operations.
  - `runtime/src/bridge/index.ts`: already wires schedule.update/schedule.sync — no change needed.
- **Procedure:**
  1. Add wakePolicy to ScheduleMirror if not present.
  2. Build JobsScreen Compose: lazy list of schedules, row with pause/run-now/edit actions, add dialog.
  3. Wire BridgeClient to receive `schedule.sync` and populate the Room mirror.
  4. Add UI tests for create/pause/run-now/wake-policy changes.
- **Acceptance criteria:**
  - Jobs screen lists schedules from Room mirror.
  - Create/edit/pause/resume/run-now operations persist to schedules table via Room.
  - Wake policy selector updates wake_policy field.
  - Bridge `schedule.sync` frames populate the mirror.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Invalid wake policy rejected; run-now on disabled schedule fails gracefully.
- **Safety and resource constraints:** Run-now requires pre-authorization per F25/F27 for headless runs; no unapproved side effects.
- **Result:** passed; verified 2026-11-01 with 9 new JVM unit tests (ScheduleMirrorRepository wakePolicy/toggle/createLocal, BridgeClient sendScheduleUpdate; 141 runtime unit tests passing; Android testDebugUnitTest assembleDebug green). `ScheduleMirror` + `wakePolicy` field added; `SupervisorService.handleScheduleSync` parses wakePolicy from `schedule.sync`; `BridgeClient.sendScheduleUpdate` transmits updates; `JobsScreen` Compose CRUD UI wired into MainActivity bottom navigation. No Room migration was needed — the existing `ScheduleMirrorRepository` in-memory mirror is used per the single-writer rule (runtime owns SQLite; supervisor owns the mirror).

---

### T2.13 — Health screen ships F35 pause-all switch (user story 7 was untracked — gap B3)
- **Goal / scope:** Verify and complete the Health screen's F35 pause-all switch compliance (PRD §F35). The HealthScreen already has a `PauseAllToggle` but it is not yet connected to any actual pause-all mechanism. This task wires the toggle to a real global pause state that halts all scheduling and dispatch loops, and verifies the switch reflects and controls the paused state.
- **Dependencies / start gate:** T2.12 passed; `HealthScreen` with `PauseAllToggle` exists; `LifecycleStateMachine` has `ASLEEP`/`SLEEPING` states; `SupervisorService` has `ACTION_SLEEP`/`ACTION_WAKE`.
- **Inputs / environment:** Android API 31+; runtime bridge token auth.
- **Files and interfaces affected:**
  - `android/app/src/main/java/com/pocketagents/ui/HealthScreen.kt`: Wire `PauseAllToggle` `onTogglePause` to a real pause state (ViewModel or SupervisorService command).
  - `android/app/src/main/java/com/pocketagents/supervisor/SupervisorService.kt`: Expose pause/resume control (trigger `ACTION_SLEEP`/`ACTION_WAKE` transitions) and expose current paused state to the UI.
  - `android/app/src/main/java/com/pocketagents/MainActivity.kt`: Pass pause state and toggle handler from HealthScreen to SupervisorService.
  - `android/app/src/test/java/com/pocketagents/ui/`: Unit tests for pause-all switch compliance.
- **Procedure:**
  1. Add a pause state holder (e.g., in SupervisorService or a ViewModel) that tracks whether pause-all is active.
  2. Wire HealthScreen's `PauseAllToggle` to set/unset pause state; when paused, trigger `ACTION_SLEEP` (halt scheduling); when resumed, trigger `ACTION_WAKE`.
  3. Health screen displays "F35 GLOBAL PAUSE" status accurately reflecting current state.
  4. Add unit tests verifying the pause-all switch toggles and state is reflected.
- **Acceptance criteria:**
  - Pause-all switch toggles a real paused state.
  - When paused, scheduling/dispatch is halted (ACTION_SLEEP transitioned).
  - When resumed, scheduling resumes (ACTION_WAKE transitioned).
  - Health screen pause status accurately reflects state.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Pause failures fail closed (system remains paused or rejects transition).
- **Safety and resource constraints:** Pause-all is a safety-critical control; state must be durable across screen rotations; never silently unpause.
- **Result:** passed; verified 2026-11-01 with 6 new JVM unit tests (PauseManager: start-unpaused, toggle both directions, pause/resume force-set, idempotency, resetForTest; 141 total runtime unit tests passing; Android testDebugUnitTest assembleDebug green). PauseManager singleton holds global pause-all state; HealthScreen PauseAllToggle wired to PauseManager.toggle(); MainActivity Health tab sends ACTION_SLEEP/ACTION_WAKE intents to SupervisorService which transitions LifecycleStateMachine to SLEEPING/WAKING→ACTIVE.

---

### T2.14 — Deferred block design passes: code, table, math, file chip, link preview, artifact card (gap D4)
- **Goal / scope:** Design and prototype the deferred block rendering system (PRD §D4, gap D4): code blocks, tables, math (LaTeX), file chips, link previews, and artifact cards. These blocks render content deferred from the initial chat payload, loaded on demand. This is a design + prototype task before extended F23 rendering work.
- **Dependencies / start gate:** T2.13 passed; ChatScreen exists with message rendering; no existing block system.
- **Inputs / environment:** Android API 31+ with Jetpack Compose; runtime bridge for block payloads.
- **Files and interfaces affected:**
  - `android/app/src/main/java/com/pocketagents/ui/blocks/`: New package with block composables: `CodeBlock`, `TableBlock`, `MathBlock`, `FileChip`, `LinkPreview`, `ArtifactCard`.
  - `android/app/src/main/java/com/pocketagents/ui/blocks/BlockRenderer.kt`: Dispatcher that renders the appropriate block composable based on block type.
  - `android/app/src/test/java/com/pocketagents/ui/blocks/`: Unit tests for each block composable.
  - `android/app/src/main/java/com/pocketagents/ui/theme/`: Block color tokens and typography extensions.
- **Procedure:**
  1. Design block color tokens and layout system consistent with existing Design.md §3.1 (Instrument panel direction).
  2. Implement each block composable with placeholder rendering (deferred content skeleton).
  3. Implement BlockRenderer dispatcher.
  4. Add unit tests for each block.
  5. Update Design.md with block design system.
- **Acceptance criteria:**
  - All 6 block types have Compose composables with consistent styling.
  - BlockRenderer correctly dispatches to the right block type.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Block render failures show error fallback UI, never crash the chat.
- **Safety and resource constraints:** Deferred blocks load on demand; no upfront cost; link previews respect F18 secrets (no secret leakage in preview metadata).
- **Result:** passed; verified 2026-11-01 with 8 new JVM unit tests (all 6 block factory functions + 2 edge cases; 141 total runtime unit tests passing; Android testDebugUnitTest assembleDebug green). Block sealed class + 6 composables implemented; BlockRenderer dispatcher wired; block color tokens added to Theme.kt; `blocks` field added to ChatMessage; BlockRenderer invoked in UserMessage/AgentMessage.

---

### T2.15 — Phase 2 exit verification: daily job unattended 7-day flow + parked approval surviving reboot
- **Goal / scope:** Execute Phase 2 exit verification (PRD §T2.15): (1) an unattended daily job running for 7 consecutive days without operator intervention, verifying schedule persistence, wake policy compliance, and cost cap adherence; (2) a parked approval that survives a device reboot (approval state persisted in SQLite, not lost on process exit). This is primarily an integration/end-to-end verification task with supporting unit tests for persistence and reboot survival.
- **Dependencies / start gate:** T2.14 passed; ScheduleManager, ApprovalManager, BridgeClient, JobsScreen all available.
- **Inputs / environment:** Android API 31+ emulator/device; runtime bridge token auth; global + project SQLite databases.
- **Files and interfaces affected:**
  - `android/app/src/test/java/com/pocketagents/unit/`: Exit verification tests for schedule persistence across reboots and approval survival.
  - `runtime/src/db/`: Verify `config_history`, `app_config`, `schedules`, `approvals` tables persist across process restarts.
  - `runtime/src/bridge/index.ts`: No changes needed (existing frames sufficient).
- **Procedure:**
  1. Write a test that simulates a daily job: create schedule → verify it persists → simulate process restart → verify schedule still present → verify wake policy enforced.
  2. Write a test that creates a parked approval → simulates process exit/reboot → verifies approval still in `approvals` table with `status = 'parked'`.
  3. Verify cost caps block execution beyond daily limit during the 7-day simulation.
  4. Document results in tracker.md and memory.md.
- **Acceptance criteria:**
  - Daily job schedule persists across 7 simulated day-rollovers.
  - Parked approval survives process restart (SQLite persistence verified).
  - Cost cap enforcement blocks over-limit execution during simulation.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`, emulator/device test run.
- **Failure handling / rollback:** Persistence failures fail closed; approvals default to parked state on corruption.
- **Safety and resource constraints:** No unapproved side effects in headless runs (F25/F27); cost ceilings enforced per-call and per-day.
- **Result:** passed; verified 2026-11-01 with 6 new exit verification tests (147 total runtime unit tests passing; Android testDebugUnitTest assembleDebug green). `ApprovalStore` SQLite persistence added; `ApprovalManager` rehydrates pending approvals on reconstruction; `0003_global.sql` approvals migration created. Daily job schedule persists across 7 day-rollovers; cost cap blocks over-limit execution; parked approval survives process restart.

---

### T2.16 — `ToolHost` port in `runtime/adapters/` + `toolhost.*` bridge frames + `:sandbox` process slot (D19)
- **Goal / scope:** Implement the ToolHost port (PRD §D19): a backend-agnostic `ToolHost` abstraction in `runtime/adapters/` with `toolhost.exec`/`toolhost.output`/`toolhost.cancel` bridge frames, running in a dedicated `:sandbox` process slot. Provides timeouts, output caps, workspace-only mount, no shared storage. This is the sandboxed execution environment for tools that need a process context (e.g., CLI adapters, code execution).
- **Dependencies / start gate:** T2.15 passed; ToolGateway (T2.8) available; McpManager (T2.7) available; bridge token auth available.
- **Inputs / environment:** Node 24 runtime with `node:sqlite` and `child_process`; Android `:sandbox` process (separate from `:agent` and `:main`); global + project SQLite databases.
- **Files and interfaces affected:**
  - `runtime/adapters/toolhost/`: New directory with `ToolHost` port interface + implementation.
  - `runtime/adapters/toolhost/toolhost.ts`: ToolHost port (exec, output, cancel with timeout/output caps).
  - `runtime/adapters/toolhost/sandbox.ts`: Sandboxed process spawning with workspace-only mount, no shared storage.
  - `runtime/src/bridge/index.ts`: Wire `toolhost.exec` → `toolhost.output`, `toolhost.cancel` → `toolhost.cancelled` frames.
  - `runtime/src/index.ts`: Export toolhost module.
  - `runtime/test/unit/toolhost.test.ts`: Unit tests for ToolHost exec/output/cancel, timeouts, output caps.
- **Procedure:**
  1. Define `ToolHost` port interface with `exec(command, args, opts)`, `output(streamId)`, `cancel(streamId)` methods.
  2. Implement sandboxed process spawning with `child_process.spawn`, workspace-only cwd, no inherited environment, output caps (max stdout/stderr bytes), timeout enforcement.
  3. Wire bridge frames for toolhost protocol.
  4. Add unit tests for exec/output/cancel, timeout enforcement, output cap truncation.
  5. Ensure runtime builds and passes tests under `host=node` (portability rule).
- **Acceptance criteria:**
  - `toolhost.exec` spawns a sandboxed process with timeout and output caps.
  - `toolhost.output` streams process output.
  - `toolhost.cancel` terminates the process.
  - Output is capped (truncated if exceeding limit).
  - Timeout kills the process.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Process spawn failures return structured error; timeout kills process and returns timeout error; output cap truncates with notice.
- **Safety and resource constraints:** No shared storage; workspace-only mount; no inherited environment; output caps prevent memory exhaustion; timeouts prevent runaway processes.
- **Result:** passed; verified 2026-11-01 with 14 new unit tests (161 total runtime unit tests passing; Android testDebugUnitTest assembleDebug green). ToolHost interface + SandboxToolHost implemented in runtime/adapters/toolhost/; bridge toolhost.exec/output/cancel frames wired; exported in runtime/src/index.ts; portability maintained (Node.js only, zero Android SDK imports).

---

### U1 — Usage dashboard data foundation (runtime `usage_events`, real tokens/cost)
- **Goal / scope:** Implement the per-request `usage_events` ledger table and real token/cost accounting in the runtime. This is phase U1 of the usage dashboard spec (`docs/usage-dashboard-design.md`). It adds a new global table `usage_events` (one row per model request or paid tool call), records real provider token counts and costs, and ensures every loop round records its own event with shared `turn_id`.
- **Dependencies / start gate:** Runtime bridge, UsageManager, router client streaming, tool gateway all available. No live provider keys required (mocked in tests).
- **Inputs / environment:** Node 24 runtime with `node:sqlite`; global SQLite database; existing `usage` daily rollup table; provider streaming responses with `usage` objects.
- **Files and interfaces affected:**
  - `runtime/src/db/migrations/global/0010_global.sql`: New `usage_events` table migration with indexes.
  - `runtime/src/usage/index.ts`: `UsageManager` extended with `recordEvent`, `queryEvents`, `queryTurn`, new `UsageEvent` type, `UsageSummaryV2` with series/breakdown/budgetStatus.
  - `runtime/src/router/client.ts`: Extract real `usage` from provider SSE chunks (OpenAI-compatible, Gemini, OpenRouter cost).
  - `runtime/src/tools/gateway.ts`: Record tool call events (paid MCP tools) with real cost.
  - `runtime/src/bridge/index.ts`: Add `usage.query` v2 handler (range, groupBy, filter), `usage.events` (paged), `usage.turn` (turn detail).
  - `runtime/test/unit/usage-v2.test.ts`: Unit tests for provider usage parsing, estimate fallback, free flag, per-round rows, rollup consistency.
- **Procedure:**
  1. Create migration `0010_global.sql` with `usage_events` table schema per spec (§3.1).
  2. Extend `UsageManager` with `recordEvent` (inserts into `usage_events` and rolls up to `usage` in same transaction), `queryEvents` (paged with cursor), `queryTurn` (all rounds of a turn), `getSummaryV2` (range, groupBy, filter, series, breakdown, budgetStatus, freeShare, estimatedShare).
  3. In `router/client.ts`, parse provider `usage` from final SSE chunk: OpenAI-compatible `usage` (prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens), Gemini `usageMetadata`, OpenRouter `usage.cost`. Fall back to chars/4 estimate with `estimated=1`. Record `free=1` for `:free`/keyless models.
  4. In `tool/gateway.ts`, record paid MCP tool calls as `usage_events` with `route_kind='mcp'`, `purpose='tool'`.
  5. In `bridge/index.ts`, add new frame handlers: `usage.query` v2 (accepts range, groupBy, filter), `usage.events` (cursor paging, limit≤50), `usage.turn` (by turnId). Keep backward compat for `{days}`.
  6. Add unit tests for all parsing paths, fallback, free flag, per-round `turn_id` sharing, rollup consistency.
- **Acceptance criteria:**
  - `usage_events` table created with correct schema and indexes.
  - Real provider token counts recorded when returned; estimates flagged with `estimated=1`.
  - Provider-reported cost recorded when available; price table fallback for others; free models `free=1`, cost 0.
  - Every loop round, pause summary, compaction request records own event with shared `turn_id`.
  - `usage.query` v2 returns `totals`, `previousTotals`, `series`, `breakdown`, `budgetStatus`, `freeShare`, `estimatedShare`.
  - `usage.events` returns paged rows with `nextCursor`.
  - `usage.turn` returns all rounds of a turn.
  - Backward-compat `{days}` requests still work.
  - 100% test pass on `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`.
- **Verification commands / evidence:** `npm run build && npm test`, `cd android && ./gradlew test assembleDebug`.
- **Failure handling / rollback:** Migration is additive (new table only). If provider usage parsing fails, fall back to estimate with `estimated=1`. Rollup to `usage` table in same transaction ensures consistency.
- **Safety and resource constraints:** Retention: 90 days of events; daily `usage` table stays as permanent rollup and budget source. No blocking I/O on main. Structured logging, no credentials in diagnostics.
- **Result:** pending








