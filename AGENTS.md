# PocketAgents — Product and Engineering Contract

Read this before changing code. It is the canonical instruction file for every agent working in this repository. Keep project rules here, not in competing `agent.md` or tool-specific copies.

## 1. Understand the product

PocketAgents turns one Android phone into its owner's private agent server. One native APK contains the chat client, a small supervisor and an embedded Node 24 runtime. Agents do on-demand and scheduled work, keep durable memory, and ask the owner before actions that need approval.

The supervisor stays available; the agent runtime does not stay running indefinitely. Work or an allowed wake starts it. Sleep fully terminates the runtime process. There is no required cloud backend and no inbound public server. Outbound model/provider and website calls still leave the phone: never claim that inference is entirely local.

The product should feel like a precise, dependable instrument with familiar messaging navigation. Preserve the owner's conversations, credentials, approvals and settings. A prettier mockup, fabricated response or passing build is not a substitute for working behavior.

## 2. Read the source of truth

Before implementation, read the relevant sections of:

- [System design and PRD](PocketAgents%20On-Phone%20Agent%20Server%20%E2%80%94%20System%20Design%20%26%20PRD.md): architecture, safety and feature requirements.
- [Layout v2 spec](design/layout-v2-spec.md): approved navigation, messaging layout and subsequent owner decisions.
- [Interactive prototype](design/PocketAgents%20%E2%80%94%20Mobile%20UI%20Prototype.html): visual reference and interactions.
- [Design system v2 (Material 3 Expressive)](design/design-system-m3.md): current visual language: colour, type, shape, motion, density and writing. The older [design system](design/design-system.md) still defines behaviour rules (approval tiers, send-while-asleep, sessions, a11y floor).
- [Implementation queue](docs/implementation-queue.md) and [agent runbook](docs/agent-runbook.md): what to build next and how (one phase per PR, independent verification agent).
- [Model-group configuration](docs/model-group-configuration.md): shared Settings/CLI/config-file contract.
- [CI validation policy](docs/ci-validation.md): selective checks, cancellation and build-minute controls.
- [Tracker](tracker.md) and [memory](memory.md): completed work, decisions, limitations and current evidence.
- [Emulator guide](emulator-guide.md): environment, install, screenshots and device procedures.

Latest explicit owner instructions take precedence. Otherwise, the PRD controls architecture and safety; Layout v2 and its owner-approved amendments control the changed UI over older design-system examples. Record conflicts in `memory.md` and flag them to the owner. Do not silently choose a conflicting interpretation or redesign the product.

“Layout v2” is separate from the original Automation Phase 2, which the tracker already marks complete. Clarify scope using the referenced document, not a phase number alone.

## 3. Stack and boundaries

- Native Kotlin, Jetpack Compose, Material 3 and Coroutines. Single Activity; no React, Next.js, Vue, Tailwind, XML layouts or Fragments. Owner-approved exceptions: `BrowserActivity` (`:browser`) and `AssistActivity` (the writing-assist sheet that must show over other apps).
- Embedded Node 24 in the APK, using the maintained nodejs-mobile fork. TypeScript bundles through esbuild into one ESM entry. No runtime node_modules discovery or application-level dynamic require/eval.
- Runtime SQLite uses `node:sqlite` in WAL mode. Room/native storage is for supervisor-local concerns such as schedule mirrors, inbox and lifecycle flags.
- Supervisor runs in `:main`; the agent service/runtime runs in `:agent`. Do not move Node into the Activity or keep it alive to simulate sleep.
- Keep runtime code portable to `host=node`. Android APIs belong in native code or host adapters, never inside portable runtime modules.
- Preserve the existing runtime boundaries: bridge, chat (turn loop and TurnEngine), router, tools/registry, db/migrations, approval, policy, cli and adapters. Put shared policy/validation at the common boundary, not in separate UI-only copies.
- Match pinned project versions. Current tooling: Gradle 8.7, AGP 8.5.0, Kotlin 2.0.0, JDK 21 at `/opt/homebrew/opt/openjdk@21`, SDK at `~/Library/Android/sdk`.

## 4. UI behavior that must not regress

### Navigation and identity

- Five root destinations: Home, Node, Asks, Memory and Settings.
- Keep the owner's **icon-only navigation**: inset active cell, active indicator, accessible names and approval badge. Settings uses the familiar Material gear. Do not replace it with labelled tabs or invent a new style without an explicit design request.
- Home is the agent conversation inbox. Node owns the lifecycle instrument and controls.
- Chat is a pushed, full-screen destination with **no bottom navigation**. Its Back action returns Home.
- Chat identity opens the editable agent profile; the overflow opens the conversation menu and that agent's sessions.
- Root Settings has **no Back button**. Nested Settings screens have Back and correct Android system-back behavior. Pushed Settings must provide a route back to its caller.

### Conversations and streaming

- Selecting an agent restores its session for the current project. Switching agent/session/project must not leak another thread's messages, pending indicator, approval or draft.
- Conversation previews and dates come from stored messages. Preserve pin preferences, including the deliberate choice to unpin every agent.
- User turns align right, have no tails, respect the 64 dp left inset and 82% width limit. Agent turns remain left-aligned without a bubble background. Insert date dividers on day changes.
- Show an immediate per-session typing state after Send, including time waiting for the first token. Transition to streaming on content; clear it on completion, failure, cancellation or interrupted connection. A response must not leave the next agent stuck typing.
- Preserve send-while-asleep: queue the message, wake safely, deliver it to the intended session and show the wake confirmation. Do not silently drop or duplicate sends.
- Follow the latest content when the user is at the bottom. Do not pull them away from older messages while they scroll. Keep a working Jump to Latest action.
- Agent replies must render Markdown rather than exposing formatting syntax as plain text. Preserve code formatting/copy, links, lists and emphasis; handle incomplete streaming syntax safely.
- Never turn model exhaustion into a successful echo, invented tool result or fake assistant response. Preserve partial output, explain the error and retain a usable retry path.

### Settings and model groups

- Root Settings is compact and exposes working Providers, Model Groups, Tools and Diagnostics destinations. Do not restore placeholder connection counts, budgets, execution states or nonfunctional rows.
- Providers lists configured entries. **Add Provider** offers a supported-provider dropdown and a masked API-key input. Validate access before reporting a successful secure save. Never display a saved key.
- **No user-entered model identifiers.** The runtime owns the supported model catalog. Model names in order editors are read-only.
- Fast is `@fast`; Pro is `@reasoning`. Retain compatibility aliases such as `@pro`; do not rename stored IDs casually.
- Fallback order uses the shared version-1 `model_groups` document. Both groups contain each supported catalog provider exactly once. Settings, CLI, file import, rollback and runtime routing must use the same validator.
- Reject unknown fields/providers/models, duplicates and incomplete orders. Save atomically and respect revisions so a stale editor cannot overwrite newer CLI changes. Save/Reset must persist and read back canonical state.
- A configured startup file intentionally reapplies its validated order on each runtime restart. Do not change precedence silently.
- Agent profile edits must preserve unrelated config fields. Every model request uses the selected agent's saved persona, group and isolated history.

### Visual and accessibility contract

- Keep Direction A: dark instrument surfaces, Space Grotesk prose, JetBrains Mono labels, Doto for countdowns, hairlines and small 3–6 dp radii.
- Orange means the owner needs to act; do not use it as general decoration. LEDs must have a readable status word or equivalent accessible description.
- Minimum 12 sp labels, 48 dp touch targets and readable contrast. At larger font sizes, grow or scroll layouts rather than hiding actions.
- Do not introduce gradients, glow, pill-heavy cards, decorative emoji, bouncing chat dots or an unrelated colour palette. The approved typing animation is a restrained amber LED/caret pulse and honours reduced motion.
- Runtime data drives metrics and status. Unknown values are honest empty states. Prototype demo data and test fixtures must never become production activity.

## 5. Safety and data custody

- Listen only on authenticated loopback (`127.0.0.1`), with a per-launch token. No public inbound listener, with one owner-approved exception (2026-11-09): the supervisor Admin Gateway for the `pa` CLI — off by default, owner-enabled per session with a TTL, bound to one interface (never `0.0.0.0`), TLS with a pinned certificate, PAKE pairing, paired devices only with scoped, revocable, time-limited tokens; the runtime bridge itself stays loopback-only (see `docs/pa-cli-design.md`). Keep native socket code inside `bridge/`.
- Provider keys persist only through Android Keystore-backed native ciphertext storage. Hand them to runtime memory each session; never persist provider keys in runtime SQLite, files, config, logs or PR artifacts.
- Native credential I/O stays off main. Supervisor must receive key-restoration acknowledgments before becoming ACTIVE or dispatching scheduled work. Restore failures must fail closed, have bounded recovery and allow safe cancellation.
- Never read secrets back into the UI. Successful validation alone is not a successful native save; surface secure-storage failures.
- Tools with side effects require a decided approval or explicit pre-authorization. Scheduled/headless runs never silently approve. Preserve destructive two-step confirmation, expiry, decision persistence and audit records.
- Provider failures, empty/truncated streams, deadlines and cancellation must remain explicit. Do not start another fallback after content has been emitted or after caller cancellation. A missing key must not poison a provider circuit.
- Keep tool/model-context results bounded, with spill-to-disk per F26. Use structured logging, no `console.log` app logging, no public TypeScript `any`, and no credentials in diagnostics.
- No blocking I/O on the UI/main dispatcher, AsyncTask, Loaders or raw Thread-based UI work. Keep composables side-effect free; use stable list keys and lifecycle-aware collection.
- Never delete/reseed user databases, clear app data, rewrite chat history or weaken safety to make a test pass. Data changes require migration planning and preservation of existing records.

Known limitations are not permission to extend them:

- Legacy runtime-encrypted provider keys are preserved but ignored; owners must re-add them once into native secure storage.
- Generic MCP-secret custody still needs a separate PRD-aligned migration.
- Startup managers use legacy `project.db` while chat uses project databases; do not unify or abandon either store without an explicit migration.
- Legacy approvals may lack thread ownership or risk metadata. Keep unknown ownership in Asks; never guess an agent/session or infer destructive policy from a tool-name substring.

## 6. How to change the project safely

1. Inspect the current branch, working tree, relevant code and references. Preserve unrelated dirty/untracked work; never reset, overwrite or stage it indiscriminately.
2. State the concrete behavior being changed and the acceptance checks. For a bug, reproduce or identify the root cause before editing.
3. Make the smallest coherent change. Do not combine a requested fix with a redesign, dependency upgrade, data migration, release bump or unrelated refactor.
4. Reuse existing components and validation. Keep rendering/parsing off main where appropriate; aim for ~30 Hz streaming updates and 60 fps scroll. Do not repeatedly parse every completed message on every token.
5. Add meaningful regression coverage for behavior/security changes. Do not remove, skip or weaken tests to obtain green results.
6. For UI changes, compare with the prototype **and the latest owner overrides** on the emulator. Check normal/narrow width, large text, keyboard, scrolling and the relevant loading/empty/error states. Restore temporary emulator overrides and remove local fixtures/forwarding afterward. Do not stop an emulator that another session was already using.
7. Report actual evidence and remaining limits. Separate mocked/provider-fixture checks from live-provider tests, and simulated scheduling from a real multi-day device run.
8. Update `tracker.md` for milestones and `memory.md` for durable decisions/conflicts. Update the spec/prototype only when the requested change alters their contract.

When delegating, give each worker an explicit scope and file ownership. The orchestrator independently reviews the diff and verification, owns integration/commits, and does not treat a worker's confidence as evidence. Workers report changed files, tests and unresolved issues without scope creep.

## 7. Validation and Git workflow

Before every task commit, run the required local checks from the repository root:

```sh
(cd runtime && npm run build && npm test)
(cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew test assembleDebug)
```

CI independently validates clean checkouts even when local checks pass. Keep one CI run per feature PR update, not duplicate feature-push and PR runs. Retain Android checks for Android, runtime, shared and build/dependency changes because the runtime is bundled into the APK; docs/design-only PRs use a lightweight gate. Preserve cancellation of superseded runs, caching and existing required-check identities. PR filtering covers the whole PR diff. Do not change release trigger/publishing policy as a side effect of CI optimization. See `docs/ci-validation.md`.

LLM calls in automated tests must be mocked; no external network in CI. For provider custody changes, also run the native Keystore instrumentation check using an isolated fixture, never real provider files. For UI/navigation changes, a successful build alone is insufficient: verify the changed flow on the emulator.

Budgets remain supervisor RSS ≤25 MB, runtime RSS ≤150 MB, cold start ≤3 s and APK <80 MB. Do not claim these are met without measuring the relevant metric. See `emulator-guide.md` for device commands.

- Make atomic, validated conventional commits (`feat`, `fix`, `test`, `chore`, `docs`). Never commit a broken build or failing tests.
- Push the **current task branch** after validation; inspect its remote and upstream first. Do not push to an obsolete hard-coded phase branch. The historical Phase 1 PR/branch instructions are superseded.
- Open/update a PR against the actual base branch (normally `main`). Describe final behavior, checks and known gaps. Opening a PR is not authorization to merge, deploy or publish a release.
- **Version and Release Evaluation Gate**: When creating or finalizing a PR, the agent MUST evaluate whether a version bump is needed by inspecting changes since the latest tag (`git log $(git describe --tags --abbrev=0)..HEAD --oneline`). If user-facing features (`feat`), major fixes, or completed milestones have landed since the last release tag, explicitly state the version impact and recommend a semver bump (e.g. `v0.5.0`) in the PR description / summary. Do not silently bundle version bumps into feature PRs; once authorized by the owner, perform the release via a dedicated `chore(release): bump version to vX.Y.Z` update to `VERSION`, `CHANGELOG.md`, and git tag.
- Never merge automatically. Respect the relevant device/phase exit criteria and explicit owner authorization.
- For a docs-only request, keep the change docs-only. Do not bundle an unfinished implementation or invoke an unrelated version/release workflow.
