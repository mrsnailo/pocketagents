# PocketAgents — App Flows

Version 0.2 (Phase 3) · Derived from PRD v1.3, `architecture.md`, `schema.md`, `api-docs.md` · Status: development baseline

Primary user paths, their data flow (UI → bridge → runtime → SQLite), and edge cases. Table/column names refer to `schema.md`; frame types refer to `api-docs.md`.

## 1. First setup (wizard)

1. Owner installs the APK, opens it → supervisor foreground service starts, posts the persistent notification.
2. Wizard checks: battery-optimization exemption (auto-request), exact-alarm permission, ROM-specific settings (phantom-process killer, auto-start on rooted custom ROMs), optionally the `pa` CLI pairing via USB.
3. Provider setup: owner may add a separate Google AI Studio API key for Gemini API, after seeing and accepting the current free-tier data-use terms; key is written to **Android Keystore** (never SQLite), provider metadata goes in `providers` (global DB). Antigravity account login and OpenCode app free models are not imported or treated as API keys. Additional provider routes require their own supported credentials and terms review.
4. First agent: name, instructions, explicit route kind/target (`api_provider` or `cli_agent`), API fallback combo only for an API route, tools allowlist, approval mode → `agents` row + first `config_history` revision. Both route kinds execute in Phase 1 via the policy-enforcing host adapter (S11); if policy cannot be enforced, CLI dispatch fails closed with `CLI_ROUTE_UNSUPPORTED`. The Phase 1 Lead Gen acceptance is on-demand research and draft with approval before any send; scheduling it nightly is Phase 2.
5. Wizard ends → state ASLEEP; supervisor registers the next alarm if a schedule exists.

Edge cases: permission denied → wizard shows a degraded-mode warning (alarms may be delayed) and re-offers the setting; owner skips providers → app works offline for notes/history, chat disabled with explanation; wizard interrupted → resumes at the incomplete step, no partial writes (transactions).

## 2. Cold-start chat (primary path)

```mermaid
sequenceDiagram
  participant O as Owner
  participant UI as Compose UI
  participant S as Supervisor (:main)
  participant R as Runtime (:agent)
  participant DB as SQLite
  participant P as LLM provider

  O->>UI: type message, tap send
  UI->>S: message (runtime asleep)
  S->>S: Room: inbox_queue ← chat.send · state → WAKING
  S->>R: start service (port, token, keys, host=android)
  R->>DB: open global + project DBs · run migrations (user_version)
  R-->>S: ready {versions}
  S->>S: state → ACTIVE · flush inbox → chat.send
  R->>DB: INSERT messages (role=user, seq) · session if new
  R->>P: chat/completions stream · combo #1
  P-->>R: tokens
  R-->>S: chat.delta ×N {messageId, blockId, blockType, delta}
  R->>DB: UPDATE messages (assistant, blocks_json, tokens)
  R-->>S: chat.done {usage: purpose=chat, cost frozen}
  R->>DB: UPSERT usage · INSERT audit_log
  Note over S,R: queue empty, chat open → IDLE (10 min)
  R->>DB: UPSERT handoffs (summary, pending work)
  R-->>S: sleep.ready {nextWake}
  S->>S: Room: next_wake · exact alarm · state → SLEEPING
  S->>R: bye → stop service
```

State changes in order: ASLEEP → WAKING → ACTIVE → IDLE → SLEEPING → ASLEEP. DB writes: `messages` (2 rows), `usage` (1 upsert), `audit_log` (1), `handoffs` (1). No writes happen in the supervisor except Room (inbox, next_wake, lifecycle flag).

Edge cases:

| Case | Behavior |
| --- | --- |
| Message sent while WAKING | Queued in `inbox_queue`, flushed after `ready`; UI shows "waking agent" |
| Provider combo exhausted | `error 3001` on the reply; run marked failed; owner notified; next attempt starts combo over |
| Budget refused mid-conversation | Pre-flight check refuses the dispatch with a model-readable reason (`error 3003`) before tokens are spent |
| User backgrounds app mid-stream | Streaming continues; IDLE grace becomes 2 min (no open chat); deltas still delivered as notifications-free UI updates on return via `chat.resync` |
| Runtime crashes mid-reply | Run marked `interrupted` at next wake (D12); supervisor posts "reply failed" notification immediately |
| Offline (no LLM connectivity) | `ALL_PROVIDERS_FAILED` after combo exhaustion with backoff retry (F26); message stays `user`-only, no partial assistant row |
| Duplicate send (double tap) | Client dedupes by message id; runtime ignores duplicate ids |
| Queue at parallelism limit | `error 2003 QUEUE_FULL`; UI shows queued state; message waits |

## 3. Approval decision (primary path)

```mermaid
sequenceDiagram
  participant A as Agent (runtime)
  participant DB as SQLite
  participant S as Supervisor
  participant O as Owner (notification/UI)

  A->>DB: INSERT approvals (pending, payload_json, policy, expires_at)
  A->>S: approval.request {notify, summary, payload}
  S->>O: notification with Approve · Edit · Reject
  alt owner decides approve / edit / reject
    O->>S: approval.decide
    S->>A: approval.decide
    A->>DB: UPDATE approvals (status, edited_payload_json, decided_at, decided_by)
    A->>DB: INSERT audit_log
    alt approved or edited
      A->>A: execute tool with (edited) payload
      A->>DB: tool result → tool_results if oversized
    else rejected
      A->>A: abort action · report rejection to run output
    end
  else headless · policy = wake_and_ask
    S->>O: notification; task → waiting_approval · job parks
    A->>DB: commit approval + task + run checkpoint + handoff
    A->>S: sleep.ready {nextWake: approval expiry}
    S->>A: bye · agent process exits
    Note over S: Room mirrors approval summary/expiry; process can sleep across reboot
    O->>S: approval.decide or expiry alarm
    S->>S: persist durable inbox event · wake agent process
    S->>A: replay decision/expiry after ready
    A->>DB: idempotently apply decision · resume run as approve/edit/reject
  else headless · policy = auto_reject
    A->>DB: UPDATE approvals (auto_rejected) · INSERT audit_log
    A->>A: skip action · report in job output
  else 30 min passes (D9)
    S->>S: expiry alarm fires even while runtime is asleep
    S->>S: persist expiry event · wake agent process
    S->>A: replay expiry after ready
    A->>DB: UPDATE approvals (expired) → treated as rejected
    A->>A: resume loop with rejection · report result
  end
```

Rule: the payload is **never executed before a decision** — `approvals.payload_json` is data until `status` leaves `pending`. `edited_payload_json` is what executes on Edit.

Edge cases: decision arrives after expiry → `error 4003`, treated as reject; unknown approval id → `error 4001`; duplicate decision → idempotent replay if same decision, `error 4002` for a conflicting second decision; user edits payload outside the allowlist → runtime re-validates and rejects with `error 4004`; approval expires while owner is viewing → card flips to `EXPIRED · TREATED AS REJECT`, supervisor persists expiry event and wakes runtime, loop resumes with rejection; reboot/dismissed notification → Room `approval_mirror` keeps it actionable and the decision wakes runtime; runtime wake fails → decision/expiry event remains in Room inbox and is retried, never dropped.

## 4. Scheduled job (primary path)

```mermaid
sequenceDiagram
  participant S as Supervisor
  participant R as Runtime
  participant DB as SQLite
  participant P as LLM provider
  participant O as Owner

  S->>S: exact alarm fires (AlarmManager)
  S->>R: start service · state → WAKING
  R->>DB: open DBs · boot pack assembly (handoffs + open tasks + pending approvals + quota)
  R->>S: ready
  R->>DB: tasks.status='open' → 'claimed' (atomic, F28) · INSERT runs
  R->>P: run job (wake_policy governs approvals)
  alt needs approval · wake_and_ask
    R->>S: approval.request {notify=true} → notification
    Note over R,DB: task → waiting_approval until decide (flow 3)
  alt needs approval · scoped_preauth
    R->>R: execute only if action matches preauth_json · else fall back to ask
  alt needs approval · auto_reject
    R->>DB: approval auto_rejected · action skipped · reported in output
  end
  R->>DB: UPDATE tasks (done/failed, output_json) · runs (status, ended) · usage (purpose=job)
  R->>S: job.status {done}
  R->>DB: handoffs · next schedules: UPDATE schedules.next_run
  R-->>S: sleep.ready {nextWake}
  S->>S: register next exact alarm · bye
  R->>R: process exits → ASLEEP
```

Edge cases: alarm fires but screen off + job needs browser → task `waiting_browser` + notification (F11, Phase 3); alarm delayed by Doze → runs when fired, next alarm unaffected; timezone/DST shift → runtime recomputes `schedules.next_run` at next wake, accepting one-shot skew; active job exceeds wall-clock cap (5 min default) → job fails with reason; `waiting_approval` checkpoint releases the runtime process, while supervisor retains decision/expiry events durably and wakes runtime to resume (D15); parked time does not consume active wall-clock budget; wake budget exceeded → defer to next allowed slot; `pause_all` on → alarms still register but jobs are skipped as cancelled; quiet hours suppress notifications only, approval expiry and job result state proceed as normal.

## 5. Browser tunnel (F11)

1. Agent emits `browser.action` (navigate/extract/click/fill) with `needsApproval` when the action submits/posts/purchases.
2. Side-effecting action → goes through flow 3 first; only a decided approval reaches the WebView.
3. Supervisor opens hidden (or visible when `visible=true`) WebView with the owner's logged-in cookies; injected script performs the action.
4. `browser.result` returns text/JSON to the runtime; cookies are never exposed to the agent.
5. WebView unavailable (screen off, headless night job) → `error 5001 NEEDS_BROWSER`; task → `waiting_browser`; owner notified.

Edge cases: page load timeout → `BROWSER_FAILED` with backoff retry; login expired → result reports an auth-wall, agent stops and reports (never attempts login itself); extraction of a huge page → truncated to the F26 result cap with spill.

## 6. Crash recovery (D12)

Single-writer rule means the supervisor cannot write the runtime's SQLite — so recovery bookkeeping is **deferred to the next wake**, executed by the runtime:

1. Runtime process dies mid-run → supervisor detects (socket close, watchdog, 45 s ping silence).
2. Supervisor immediately posts "run interrupted" notification from its own knowledge (it started the service).
3. On the next wake, the runtime scans `runs` with `status='running'` and no heartbeat → marks them `interrupted`, releases task claims (or lets leases expire, F28), writes `audit_log`, and reports to the owner.
4. Next alarm was registered before the crash if a `sleep.ready` happened; otherwise the schedule fires per its own `next_run` (alarms are independent of runtime health).

## 7. Delegation (F12, F28)

1. Lead agent inserts child rows into `tasks` (`status='open'`, `parent_task_id` set).
2. Worker agents claim with the atomic update:
   ```sql
   UPDATE tasks SET status='claimed', claimed_by=:run_id, claim_expires_at=:lease
   WHERE id=:task_id AND status='open';
   ```
   Exactly one winner; losers poll/back off.
3. Lease expiry (no progress) returns the task to `open`; a crash has the same effect without coordination.
4. Pre-flight budgets apply to fan-out: if dispatching N sub-agents would breach a budget, the fan-out is refused with a model-readable reason (F27).

## 8. CLI configuration (`pa apply` / `pa diff`)

1. `pa pair` over adb or Wi-Fi → scoped, time-limited token stored in the CLI config.
2. `pa diff -f pocketagents.yaml` → `POST /api/v1/diff` → supervisor computes changes against current config (agents, skills, MCP, schedules, preauthorizations).
3. `pa apply -f` → `POST /api/v1/apply` → supervisor validates, wakes the runtime if needed, forwards writes.
4. Runtime writes: `agents`/`skills`/`mcp_servers`/`schedules` rows, one `config_history` revision per changed entity (F31), then `schedule.sync` back to the supervisor, which re-registers alarms.
5. Rollback: `pa apply` with a previous revision restores from `config_history.snapshot_json`.

Reconciliation semantics (D14 — resolves A2): the yaml file is the **baseline** for fleet setup; the phone edits agents (combo, mode, tools) against already-registered providers. `pa apply` diffs **per-entity** and never silently deletes entities created outside the file — deletion requires `--prune` or explicit `pa agent delete`. Every write from either side appends one `config_history` revision with `changed_by`, so the audit trail explains any surprise diff.

Error states: YAML fails validation → apply aborts atomically with per-entity errors; token expired/scope insufficient → 401/403; runtime asleep → supervisor wakes it for writes, answers reads from its cache.
