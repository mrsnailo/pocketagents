# PocketAgents — Gaps & Conflicts

Version 0.1 · 2026-10-28 · Sweep of: PRD v1.2 · `architecture.md` · `schema.md` · `api-docs.md` · `app-flow.md` · `features.md` · `tracker.md` · `memory.md` · `.clinerules` · `design/design-system.md`

Each item: where it lives, what breaks, a proposed fix, and who decides. Nothing here changes any doc — resolve each by editing the named doc or recording a `memory.md` deviation.

## A. Conflicts (documents disagree)

### A1 — In-app config writes have no defined transport · Severity: HIGH
`architecture.md` §4.4: "UI talks to the supervisor layer only, never to the runtime socket directly." But the bridge catalog (`api-docs.md` §1.4) defines no frame for agent CRUD, notes edit, approval-mode change, skill attach, or pause-all — and the Admin API (§2) is "disabled by default, opened per session via `pa tunnel up`" for the CLI. So the chat client can send messages and decide approvals, but there is no path for the phone UI to create an agent (F5), edit a note (F8), or change an approval mode.
**Fix:** either add supervisor→runtime frames (`agent.update`, `note.write`, `config.pause_all`) to the §1.4 catalog, or state that the UI's write path is the same loopback HTTP Admin API with an implicit `local-ui` token scope. Pick one, update both docs.

### A2 — Where the router is configured: UI or CLI? · Severity: MEDIUM (corrects an earlier assumption)
The docs support **both**. PRD §4.7 lists an Agents screen "name, instructions, model combo…"; F4 ("configured through the UI/CLI", `features.md`); F5 ("create/edit/delete agents from UI and CLI"); `app-flow.md` §1 has the setup wizard enter provider keys on the phone. But PRD §17 makes `pa apply -f pocketagents.yaml` the declarative front door for "router combos". No doc says which is authoritative: does a later `pa apply` clobber an agent the user edited on the phone? Does the UI offer full provider CRUD or only combo selection from the existing `providers` rows?
**Fix:** one paragraph in PRD §17: yaml is the baseline for fleet setup; the phone UI edits agents (combo, mode, tools) against providers already registered; `pa apply` diffs per-entity and never silently deletes entities created elsewhere — every write appends `config_history` (F31) either way.

### A3 — Watchdog kills a job that is only waiting for approval · Severity: HIGH
Watchdog: force-stop after "10 minutes without progress" (PRD §5, `architecture.md` §4.1). Approval expiry default: 30 minutes (D9). `app-flow.md` §4: a headless `wake_and_ask` job parks in `waiting_approval` "until decide". A night job that asks at minute 1 is force-killed at minute 11 while the approval is still decidable — the owner wakes to "run failed" instead of a pending approval.
**Fix:** define `waiting_approval` / `waiting_browser` as progress states that pause the watchdog clock, with a hard wall-clock ceiling (the run cap, default 5 min per F27, or an explicit job cap) so a parked job eventually expires cleanly and the approval expiry produces `expired → rejected` and a reported job result.

### A4 — Phase 1 gate differs between docs · Severity: MEDIUM
`tracker.md` starts Phase 1 when "S01–S05 pass"; PRD §13.5 says Phase 0 exits when "all P0 spikes pass" — and no doc classifies S06–S11 as P0/P1. S06 (WebView) and S09 (process split) plausibly gate Phase 1 work (T1.5, and browser frames already in `api-docs.md` §1.4).
**Fix:** annotate every spike in `tracker.md` Phase 0 with P0/P1 and make the Phase 1 dependency list match, or change PRD §13.5 to the S01–S05 rule.

### A5 — Error code 4004 used but never defined · Severity: LOW
`app-flow.md` §3 rejects an edited payload outside the allowlist "with `4004`-style detail". `api-docs.md` §1.5 has no 4004.
**Fix:** add `4004 APPROVAL_EDIT_REJECTED` (not retryable) to the §1.5 table.

### A6 — Supervisor "approval inbox" has no Room table · Severity: MEDIUM
`architecture.md` §2 Room is "schedule mirror, approval inbox, lifecycle flags" and §4.1 gives the supervisor the approval inbox; D6 and `schema.md` §5 define Room entities with no approvals mirror. After a reboot or notification dismissal, the supervisor has no local record of pending approvals, and the runtime is ASLEEP — so the owner cannot decide, and the approval silently expires.
**Fix:** either accept it (expiry = reject, documented) and drop the "approval inbox" claim, or add a tiny `approval_mirror` Room entity written from `approval.request` frames and cleared on `approval.decide`/`chat`-style sync.

### A7 — Screen lists: PRD seven vs prototype five · Severity: LOW (deliberate, but undeclared)
PRD §4.7 defines Chat / Approvals / Jobs / Agents / Memory / Usage / Health. The delivered prototype (`design/`) has home / chat / approvals / memory / agent, merging usage into the agent screen and omitting Jobs and Health; `tracker.md` T1.9 tells implementers to "build to match" it. Jobs CRUD is a real gap — schedules have no screen at all.
**Fix:** note the merge in `design-system.md` §"Screens" explicitly as v1 scope decisions, and plan a Jobs screen before T2.1 (Phase 2), not T1.9.

## B. Behavior not specified anywhere

### B1 — What happens when a headless approval expires · HIGH-adjacent
Expired → "treated as rejection and audited" (D9, `api-docs.md` §1.4). Undefined: does the job resume the agent loop with the rejection, mark the task failed, or park until the next wake? Interaction with A3; needs one decision in `app-flow.md` §3/§4.

### B2 — §18 chat interactions have no data model
Reply / edit-and-resend / branch / unread badges / swipe-to-archive (PRD §18, Telegram-style) — `messages` has no `reply_to`, `edited_at`, or branch column; `sessions` has no archive/unread fields. `ChatSend.replyToMessageId` (`api-docs.md`) cannot be persisted. Add columns in `schema.md` §3 or declare these blocks Phase 2+ in `features.md`.

### B3 — Pause-all (user story 7) is homeless
No F-ID, no tracker task, no screen, only a passing `pause_all` lifecycle flag in `app-flow.md` §4. Give it an ID (F35 or fold into F13) and a task.

### B4 — Cron, timezone and DST
The supervisor re-registers alarms on timezone change (PRD §4.1) but nothing says who recomputes `schedules.next_run` for a `cron_expr` after a DST shift (the runtime owns schedules, D1). One sentence in `app-flow.md` §4: recompute at next wake and accept the one-shot skew.

### B5 — Migration time vs the 3 s cold-start budget
`ready` comes after "open DBs · run migrations" (`app-flow.md` §2). Migrations can exceed the WAKING budget (S05 measures cold start but not post-migration start). Budget migrations inside 3 s, or add a `waking.slow` UI state and measure it in S05.

### B6 — Provider free-quota estimate formula
F4/usage tracking promise an "estimate of remaining free quota" (PRD §4.3, §4.7) and the boot pack carries "quota state" (F29) — no doc defines how an estimate is derived from `router_state.tokens_used_today` when provider limits are undocumented. Decide the heuristic (per-provider daily token ceiling entered in `providers.config_json`) or downgrade the UI to "tokens today vs your own cap".

### B7 — `preauth_json` / `action_pattern` matching language
`schema.md` shows `'http_fetch:POST:https://…/*'` but never says whether `*` is glob or regex, who validates it, or what happens when the agent tampers with args after pre-auth matches. Needs a grammar (recommend: fixed 3-field glob, exact-match on scheme+host+path, harness re-checks per call).

## C. Contract & schema bugs

### C1 — `usage` UNIQUE silently defeated by NULLs
`schema.md` §2: `UNIQUE (day, provider, model, purpose, project_id, agent_id)` with nullable `project_id`/`agent_id`. SQLite treats NULLs as distinct, so "global/embedding" rollup rows never collide — the documented upsert (app-flow §2) would insert duplicates. Fix: use `''` sentinels instead of NULL, or a partial unique index per row-shape.

### C2 — Cross-database reference: `preauthorizations.job_id`
`preauthorizations` lives in global.db; `schedules` live in `p_<project>.db`. The `scope='job'` FK is unenforceable and project deletion orphans it. Fix: keep the id, define cleanup as a runtime job on project delete, and note "no FK across DBs".

### C3 — `router_state` day rollover
PK `(provider, model)` includes no day dimension: who resets `tokens_used_today` at midnight, and what is `day` for (validity marker?). One line in `schema.md`: at first use, `if day != today then reset` (single writer makes it race-free).

### C4 — Keystore secret registry has no scheme
Keys live in Keystore "referenced by provider id" (`schema.md` providers comment), but `pa secret set` and F18 MCP secrets have no defined reference format or namespace (provider vs mcp server vs gateway token), no listing endpoint (write-only), and no wipe-on-project-delete policy. Define a `secrets` key format (`<kind>:<id>`) and where the list of *which* secrets exist (not their values) is enumerable for `pa doctor` ("provider keys present", F20) — doctor currently cannot check a store it cannot list.

### C5 — Missing Admin API endpoints
CLI commands exist without backing routes (`api-docs.md` §2): `pa job add|run|pause` (only run/pause on existing ids; create/edit missing), `pa wake next`, `pa secret set` (PUT /secrets exists — ok), `pa export`, `pa logs` (ok). Either add `POST/PUT /api/v1/jobs`, `GET /api/v1/export`, or trim the command table in PRD §17.

### C6 — §16's four layers: skills/MCP attach not in any contract
`skills`/`agent_skills`/`mcp_servers` rows exist (schema) and `PUT /api/v1/skills` / `PUT /api/v1/mcp` (api-docs) — but `PUT` on a collection with no path shape or body schema, and F31 claims every change appends `config_history` for entities listed as 'agent' | 'skill' | 'mcp_server' | 'preauthorization' (schema comment) while PRD §20.2 says "agent/skill/approval-rule". Align the entity-type enum with the actual versioned entities (schedules are not versioned — is that intended? PRD F31 says approval rules; `preauthorizations` covered, schedules not).

## D. Process & tracker gaps

### D1 — Open questions Q3–Q9 are untracked
`tracker.md` / `memory.md` carry only Q1, Q2, Q10, Q11, Q12. Still open from PRD §14/§19 with real dependencies: **Q3** embeddings at launch (blocks T2.4), **Q4** quiet hours (blocks nothing yet but `app_config.quiet_hours` key already reserved), **Q5** first real workflow (the prototype demo-data story invents "Lead Gen" — nothing formal), **Q6** Treg vs local registry first (blocks T2.8), **Q7** admin paths start with Tailscale? (F21 already decided "USB + Wi-Fi first" — close Q7 as answered, or reopen), **Q8** cloud target shape (F16 host=node suite only needs Linux; portability ordering), **Q9** day-one skills (blocks T2.6). Add them to `tracker.md` "Blocking decisions" and `memory.md` with the blocked task IDs.

### D2 — CI is promised but unscoped
F16 acceptance: "CI runs the `host=node` suite on every commit" (`features.md`). No tracker task creates CI; `.clinerules` doesn't mention it. Add T1.x or a Phase 1 exit note.

### D3 — §12's bundled JS linter/test runner is not a requirement
PRD §12 says v1 agents can "run only tools bundled in the app (for example a JS-only linter or test runner)" — that tool appears in neither PRD §4.5's built-in list nor `features.md`. Either add an F-ID (P2) or remove the promise from §12.

### D4 — Design system vs PRD §18 block catalogue
`design-system.md` specifies all ten block types but the prototype renders only six; code/math/artifact/link-preview/file blocks have no visual treatment yet. It is documented — but PRD §20.4 moved F23 (rich blocks) into MVP/Phase 1 while T1.9's reference prototype cannot show five of the ten blocks. Flag before T1.9: those five need design passes (or F23 acceptance narrows to six blocks for Phase 1).

### D5 — Approval expiry UI vs 30-min default
The approvals card shows the countdown; nothing defines the UX when expiry hits mid-view (does the card flip to "EXPIRED", does the run update?). Prototype shows `expired` only as a lifecycle; decide in `app-flow.md` §3 edge cases.

### D6 — F15's host choice was framed as Termux vs Shizuku only
PRD §12 / Q12 / S11 compare two *external-app* hosts, but the `techjarves/Mobile-Harness` evaluation (D19) shows a third option that removes the install friction entirely: bundle PRoot + a Linux rootfs in-app (72 MB download / 369 MB disk for Ubuntu + Node + git; 570 MB / 867 MB with the Android toolchain). Trade-offs: PRoot is **not** an isolation boundary (same app UID, can read app-private DB/notes), while Termux is a separate UID and therefore safer for untrusted commands; PRoot is GPL-2.0, and its reference implementation keeps `targetSdk 28` for sideload and lists the Play exec-runtime decision as unresolved. **Resolution (D19):** do not pick the backend now — define the `ToolHost` port + `toolhost.*` frames + `:sandbox` slot first (T2.16), run S11 as a three-way spike at Phase 3, prefer bundled PRoot for UX, keep Termux/Shizuku as fallback adapters. Recorded in `memory.md`; PRD §12 untouched.

## E. Consistency confirmed (no action)

- D1–D13 chain across `memory.md` ↔ architecture/schema/api-docs matches; SQLite-not-Postgres and Compose-only are consistent everywhere.
- Loopback-only rule holds across PRD §6/§8/§17, architecture §8, `.clinerules` §2/§6.
- Keystore-per-session + never-on-runtime-disk rule stated identically in PRD §4.1/§8, architecture §4.1/§8, api-docs §1.1, schema invariants §7, `.clinerules` §2.
- Phase F-ID assignments (PRD §19/§20.4) match `features.md` tiers and `tracker.md` tasks, except D4 above.
- Single-writer rule respected by D11 (`schedule.update` → `schedule.sync`) and crash recovery (D12).
- Budget numbers (25/150 MB, 3 s, 80 MB, 2 GB, 3%/day, 2 parallel) identical in PRD §9, architecture §9, `.clinerules` §7, `memory.md`.

## Suggested resolution order

1. **A3 + B1** (watchdog vs parked approvals) — safety and the nightly flagship flow both depend on it; one decision, three doc edits.
2. **A1 + A2** (config write path, UI vs CLI router ownership) — answers today's "does router config happen in the mobile client?" question permanently and unblocks design for the setup screen.
3. **C1–C5** — schema/API fixes before any code exists; cheapest now.
4. **D1** — put Q3–Q9 into the tracker so blocking is visible.
5. **A7 + D4** — design follow-up: Jobs screen + the five unrendered blocks before T1.9 starts.

## Resolutions — owner-decided 2026-10-28

Applied to the derived docs the same day; `memory.md` carries D14–D18. PRD untouched (source of truth; nothing below contradicts it, they resolve its open edges).

| Finding | Decision | Landed in |
| --- | --- | --- |
| A1 | **New bridge frames** — `config.set/delete/sync`, `note.write/sync`, `pause_all` (D16) | `api-docs.md` §1.4 · `architecture.md` §4.4 rule kept |
| A2 | **Both live, yaml diffs** — per-entity diff, no silent delete without `--prune`, one `config_history` stream (D14) | `app-flow.md` §8 · `api-docs.md` §4 |
| A3 + B1 + D5 | **Park counts as progress** — watchdog clock pauses while parked; expiry resumes the loop as a rejection with a clean reported result; card flips to `EXPIRED` | `api-docs.md` §1.4/§1.5 · `app-flow.md` §3/§4 · `architecture.md` §4.1 (D15) |
| A4 | **P0 = S01–S05 + S09**; rest P1 gated on their features | `tracker.md` Phase 0 |
| A5 | `4004 APPROVAL_EDIT_REJECTED` defined | `api-docs.md` §1.5 |
| A6 | **Mirror approvals in Room** — `approval_mirror` entity (D17) | `schema.md` §1/§5 · `architecture.md` §10 |
| A7 | Five-screen merge declared deliberate; **Jobs screen = T2.12**, Usage→Agent, Health→Home | `design-system.md` §5 |
| B2 | **Full interaction model** — reply/edit-of/branch DAG + archived/unread columns; bridge `editOfMessageId`/`branchFromMessageId` (D18) | `schema.md` §3 · `api-docs.md` §1.4 |
| B3 | **F35 pause-all** (P1, Health screen switch, `pause_all` frame) + T2.13 task | `features.md` · `tracker.md` |
| B4 | Timezone/DST: runtime recomputes `next_run` at next wake; accept one-shot skew | `app-flow.md` §4 |
| B5 | S05 now measures cold start **including migrations** | `tracker.md` S05 |
| B6 | Free-quota estimate = owner-entered `free_tier_daily_tokens` in `providers.config_json`; no public limit → own-cap display | `schema.md` §2 |
| B7 | Preauth grammar: 3-field glob `tool:method:URL-glob`, `*`/`**` semantics, harness re-checks final args | `schema.md` §2 |
| C1 | `usage.project_id/agent_id` → `NOT NULL DEFAULT ''` sentinels, no FK (history outlives deletes) | `schema.md` §2 |
| C2 | Documented cross-DB: project-delete sweeps preauth rows in one transaction | `schema.md` §2 |
| C3 | Day rollover rule at first use, single writer | `schema.md` §2 |
| C4 | Keystore alias scheme `secret:<kind>:<name>`; row tables enumerate names; wipe rides `config.sync` | `schema.md` §6 |
| C5 | Jobs CRUD endpoints added; `pa wake next` = one-time job; `pa export` → 404 until F14 Phase 3 | `api-docs.md` §2 |
| C6 | Schedules intentionally not versioned; audit_log covers changes | `schema.md` §2 |
| D1 | Q3 FTS-only · Q4 quiet hours = notifications only · Q5 **Lead Gen nightly** · Q6 local registry only · Q7 closed by F21 · Q8/Q9 added to pending list | `tracker.md` · `memory.md` |
| D2 | **T1.15 CI** task added (`host=node` suite every commit) | `tracker.md` |
| D3 | Unresolved — needs a PRD edit: either add the bundled JS lint/test tool as an F-ID or drop the §12 example | PRD v1.3 owner call |
| D4 | **F23 split**: MVP = the 4 blocks the prototype demos; six deferred blocks get design passes in **T2.14** | `features.md` · `design-system.md` §5 |

Still open after this pass: **D3** (PRD wording — bundled lint/test tool needs an F-ID or removal from §12), the PRD-side reflect of Q3–Q7 answers when the PRD next revs, and the standing product questions Q1, Q2, Q8, Q9, Q10–Q12.
