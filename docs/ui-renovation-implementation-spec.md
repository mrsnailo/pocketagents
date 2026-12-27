# Native UI renovation: implementation spec

**Status**: Ready for implementation. Phases R0–R9; each phase gets its own PR.
**Design sources** (when this spec and the sources disagree, the sources win on visuals and this spec wins on engineering):
- `design/design-system-m3.md`: tokens, density, components, flow changes, writing.
- `design/settings-skills-mcp-spec.md`: skills, MCP and per-agent capabilities.
- `design/PocketAgents — Mobile UI Prototype.html` (build 0.17): the visual and interaction reference for every screen.

**Rules**: `AGENTS.md` applies in full. Phases are gated by an **independent verification agent** (§2), and the implementer never certifies its own phase.

---

## 0. Ground truth (main @ `b3afb70`)

The implementing agent must re-check these facts before starting. If any has changed, update this section in the phase PR.

| Fact | Value | Consequence |
|---|---|---|
| Compose BOM | `2025.10.00` (material3 1.4.0) — corrected 2026-11-07 (R2): the previous row still described the pre-R0 `2024.09.00` state | Has no expressive APIs (`ButtonGroup`, `ToggleButton`, `HorizontalFloatingToolbar`, `LinearWavyProgressIndicator`, `MaterialShapes`); R2 uses its sanctioned fallbacks |
| Compose UI test deps | Robolectric + Roborazzi + `ui-test-junit4` exist (R0); `ui-test-manifest` must be on the classpath for BOTH variants — `debugImplementation` makes `testReleaseUnitTest` fail | R2 flips it to `implementation(...)` |
| graphics-shapes | **R0 claimed `androidx.graphics:graphics-shapes:1.1.0` pinned, but `origin/main` (`a46da59`) does not contain it** — corrected by R2 | R2 pins `androidx.graphics:graphics-shapes:1.1.0` (exact) and uses `Morph`/`RoundedPolygon` for `NodeShape` (no `MaterialShapes` in M3 1.4.0) |
| minSdk / target | 31 / 35 | Dynamic colour is always available. Edge-to-edge is required on 35. |
| Theme | `ui/theme/Theme.kt`: ~30 `Color*` constants, `InstrumentMono/Sans/Readout`, fonts Doto / Space Grotesk / JetBrains Mono | Replaced by `PaTheme`. Old tokens are deleted in R9. |
| Navigation | `MainActivity.kt` `Screen` sealed class, 5 `TABS` (Home, Node, Asks, Memory, Settings), plus `showChat` / `showProfile` / `showProviders` booleans in `AppShell` | R1 replaces this with a tested `NavState` reducer and 4 tabs |
| Asks | `AsksScreen(request: ApprovalRequest?)` holds **one** request | R4 adds a queue. The runtime has no `approvals.list`, so R4 adds it. |
| Orphan screens | `JobsScreen`, `UsageScreen` have no call site. `HealthScreen` sits inside `NodeScreen`. | R3 links them from the Node screen |
| Agent config | `AgentProfileScreen` + `AgentConfigPanel` (756 lines), skill toggles that are really built-in tools | Replaced in R8b |
| Settings | `SettingsScreen` / `SettingsViewModel` / `SettingsModels` | The owner's uncommitted Settings work in the main checkout is skipped (owner decision, 2026-11-05) |
| Bridge RPCs present | `agents.*`, `approval.decide/expire`, `chat.*`, `config.*`, `health.query`, `health.pause_all`, `keys.*`, `mcp.list/upsert/delete/call_tool`, `notes.*`, `projects.*`, `schedule.*`, `secrets.set`, `sessions.*`, `skills.list/get/import/attach/detach/listForAgent/rollback`, `tools.settings.*`, `usage.query` | Phases R4 and R8a add the missing ones. Each new RPC has runtime tests. |
| Environment traps | See §8 | |

## 1. Phase map

| Phase | Name | Depends on | Runtime change? |
|---|---|---|---|
| R0 | Foundations: deps, fonts, icons, colour schemes, theme prefs, test harness | — | no |
| R1 | App shell: 4-tab nav, `NavState`, back, snackbar and sheet hosts, edge-to-edge | R0 | no |
| R2 | Component library + node shape | R0 | no |
| R3 | Agents (Home) + Node + Usage/Jobs re-homed | R1, R2 | no |
| R4 | Asks queue, inline answering, deferred decline with Undo | R1, R2 | **yes**: `approvals.list` |
| R5 | Chat restyle + header → agent settings + composer | R1, R2 | no |
| R6 | Memory | R1, R2 | no |
| R7 | Settings General: appearance, providers, model groups, tools, diagnostics | R1, R2 | no (owner's uncommitted Settings work skipped) |
| R8a | Runtime: skills install/resolve, MCP client + per-agent RPCs | — (can run alongside R3–R7) | **yes** |
| R8b | Settings Skills/MCP/Agents tabs + Agent settings (draft + floating toolbar) | R7, R8a | no |
| R9 | Cleanup, a11y, performance, full matrix | all | no |

R3–R7 can be done in any order once R1 and R2 have merged. Keep each PR under ~1,500 changed lines (excluding generated files and screenshot baselines). Split a phase if it grows past that.

## 2. Verification model

### 2.1 Roles

- **Implementer agent:**
  - builds one phase on a branch `ui/r<N>-<slug>` from the latest `main`;
  - opens a draft PR;
  - fills `docs/ui-renovation/evidence/R<N>.md` with command output and screenshots.
- **Verification agent:**
  - a **fresh** agent with no shared context;
  - it checks out the PR branch, re-runs every gate itself, and writes `docs/ui-renovation/verification/R<N>.md` with a verdict: `PASS`, `PASS WITH NOTES` or `FAIL`, each with reasons;
  - it does not fix code, but it may push a commit that adds only its report;
  - the implementer's evidence file is a claim to check, not proof.
- **Owner** reads the verdict and merges. Agents never merge (AGENTS.md).

A phase is done only when the verification report says `PASS` or `PASS WITH NOTES` and every note has an owner decision.

### 2.2 Verification agent prompt (copy as is, fill in N)

```
You are the verification agent for PocketAgents UI renovation phase R<N>.
Repo: <path>. Branch: ui/r<N>-*. Read AGENTS.md, docs/ui-renovation-implementation-spec.md
(§0, §2, §3, §8 and the R<N> section), design/design-system-m3.md, and the prototype screens
named in R<N>. Do NOT read the implementer's evidence file until you have run every gate
yourself. Then:
1. Run each gate in the R<N> "Gate" table exactly. Paste command, exit code, and the
   relevant output lines.
2. Run the common gates in §3.
3. Compare each listed screenshot with the prototype screen (open the HTML, set the same
   state and theme). List concrete differences: spacing, colour role, shape, copy, missing state.
4. Try to break it. At least 5 adversarial checks: rotation, process death, 200% font,
   320 dp width, TalkBack focus order, rapid double taps, offline bridge, and empty or very long data.
5. Check scope: list every changed file. Flag files outside the phase's scope list.
6. Write docs/ui-renovation/verification/R<N>.md: verdict, gate table with evidence,
   differences, adversarial findings, scope findings. Verdict FAIL if any mandatory gate fails,
   a test was weakened or deleted, or the scope was exceeded without a note in the PR.
Do not modify product code.
```

### 2.3 Evidence format (both files)

```
## G<N>.<k> <gate name>
Command: <exact command>
Exit: 0
Output (trimmed): <the lines that prove it>
Screenshot: docs/ui-renovation/shots/R<N>/<name>.png   (if visual)
Result: PASS | FAIL — <one line>
```

## 3. Common gates (every phase)

| ID | Gate | Command | Pass |
|---|---|---|---|
| C1 | Runtime build + tests | `cd runtime && npm run build && npm test` | exit 0; test count ≥ previous main |
| C2 | Android unit tests + debug build | `cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew test assembleDebug` | exit 0; test count ≥ previous main |
| C3 | Screenshot tests | `./gradlew verifyRoborazziDebug` (from R0 on) | exit 0. Any changed baseline was re-recorded on purpose and shows up in the PR diff with a reason. |
| C4 | No weakened tests | `git diff main -- '**/test/**' '**/androidTest/**'` reviewed | No deleted or loosened assertions without a written reason |
| C5 | No credential leakage | `grep -rnE "(api[_-]?key|token|secret)\s*=\s*\"[^\"]{8,}" android/app/src` | No hits. Prototype rule: key and token text never enters UI state. |
| C6 | Copy rules | grep for new ALL-CAPS string literals in changed Compose files: `rg -n '"[A-Z][A-Z0-9 ·]{5,}"' <changed .kt files>` | No new all-caps UI strings. Sentence case per design-system-m3 §7. |
| C7 | Old-token creep | `rg -n "InstrumentMono\|InstrumentSans\|InstrumentReadout\|ColorScreen\|ColorPaper" <changed .kt files>` | No **new** uses in migrated files. Each migrated file has zero uses. |
| C8 | Emulator smoke | §8 procedure; install the debug APK and walk the phase's flows | Flows work; screenshots captured at 1080×2400 / 420 dpi |
| C9 | Supervisor memory | `adb shell dumpsys meminfo com.pocketagents \| grep TOTAL` after 60 s idle on Home | `:main` PSS is no more than **main's baseline + 2 MB**. Record the baseline in the R0 evidence. |

## 4. Shared engineering decisions

- **Theme entry point:** `PaTheme(content)` in `ui/theme/PaTheme.kt`.
  - It wraps `MaterialExpressiveTheme(colorScheme, typography, shapes, motionScheme = MotionScheme.expressive())`.
  - If `MaterialExpressiveTheme` is unavailable in the pinned version, use `MaterialTheme` plus an internal `LocalPaMotion`.
  - Write down which one was used in the R0 evidence.
- **Colour:**
  - `ui/theme/AccentSchemes.kt` is **generated**, never hand-edited, by `scripts/gen-color-schemes.mjs` (Material Color Utilities `SchemeTonalSpot`, contrast 0.0).
  - The script uses the same seeds as the prototype: spruce `#2E6B5B`, ocean `#2F5F8A`, moss `#5A6B2E`, rose `#8E4A5C`, iris `#4F5B92`, slate `#4A6572`, and ask `#E0892B` harmonized.
  - It also writes `design/color-schemes.json`, which the prototype's `SCHEMES` constant must match.
  - The ask roles live in a separate `PaExtendedColors` provided through `LocalPaColors`, because `ColorScheme` has no slot for them.
- **Dynamic colour:**
  - Add a third accent option, "Wallpaper", using `dynamicLightColorScheme` / `dynamicDarkColorScheme`.
  - Ask colours stay harmonized: blend the ask seed toward the dynamic primary with `Blend.harmonize`. Port that function into Kotlin, about 20 lines with a unit test.
- **Theme prefs:**
  - `ThemePrefs` (SharedPreferences, same pattern as `ChatPrefs`) stores `mode: SYSTEM|LIGHT|DARK` and `accent: SPRUCE|…|WALLPAPER`.
  - Read it synchronously before the first frame, so the wrong theme never flashes.
- **Fonts and icons:**
  - Bundle the **Roboto Flex** variable TTF (OFL) in `res/font` and use it through `FontVariation.Settings` (`wdth`, `wght`, `opsz`). Also bundle **Roboto Mono** 400/500.
  - Do not use downloadable fonts, because the app must work offline.
  - Icons: import **only the icons in use** from Material Symbols Rounded (Apache-2.0) as vector drawables into `res/drawable/ms_*.xml`, plus filled variants where the nav needs them.
  - The list of icons lives in `scripts/icons.txt` and the import is scripted.
  - Do **not** add `material-icons-extended`, because of APK size.
- **Navigation:**
  - `NavState` is a pure Kotlin data class with a `reduce(state, NavEvent)` function in `ui/nav/NavState.kt`. It is unit tested and has no Compose imports.
  - `AppShell` renders from it. Use `BackHandler` for back.
  - Save each destination's scroll position with `rememberSaveable` keyed by destination.
- **Snackbars and sheets:**
  - There is one `SnackbarHostState` and one sheet slot at shell level, exposed through `LocalPaUi`.
  - Screens never create their own hosts.
- **Strings:**
  - All new UI copy goes into `res/values/strings.xml`. Copy is taken word for word from the prototype unless the PR notes why.
  - Plurals use `plurals`.
- **Don't change behaviour while restyling:**
  - R3/R5/R6/R7 restyle screens. If a ViewModel's public API has to change, add a test first.
  - Existing tests (`ChatViewModelTest`, `NotesViewModelTest`, `SettingsViewModelTest`, `JobsViewModelTest`, etc.) must pass **unchanged**, except where a phase explicitly lists the change.

## 5. Phases

### R0: Foundations

**Scope:** `android/app/build.gradle.kts`, `android/gradle*`, `ui/theme/{PaTheme,AccentSchemes,PaColors,PaType,PaShapes,ThemePrefs}.kt`, `res/font/roboto_flex*.ttf`, `res/font/roboto_mono_*.ttf`, `res/drawable/ms_*.xml`, `scripts/gen-color-schemes.mjs`, `scripts/import-icons.mjs`, `scripts/icons.txt`, `design/color-schemes.json`, test sources.

**Steps:**
1. **Upgrade the Compose BOM** to the newest stable release whose material3 is ≥ 1.4.0.
   - If the expressive components (`ButtonGroup`, `ShortNavigationBar`, `HorizontalFloatingToolbar`, `LoadingIndicator`, `LinearWavyProgressIndicator`, `MaterialShapes`) need a newer material3 alpha, pin that exact version explicitly and record it.
   - Add `androidx.graphics:graphics-shapes` (stable).
   - Add the opt-in `-opt-in=androidx.compose.material3.ExperimentalMaterial3ExpressiveApi`.
2. **Test dependencies:**
   - `testImplementation`: `org.robolectric:robolectric`, `io.github.takahirom.roborazzi:roborazzi` (+ `roborazzi-compose`, `roborazzi-junit-rule`) and `androidx.compose.ui:ui-test-junit4`.
   - `debugImplementation("androidx.compose.ui:ui-test-manifest")`.
   - Apply the Roborazzi Gradle plugin and set `testOptions.unitTests.isIncludeAndroidResources = true`.
   - Pin every version exactly.
3. **Fonts:** bundle the fonts and build a `PaTypography` that maps design-system-m3 §3 Type onto the M3 type scale. Emphasized roles use `wdth` 112–125.
4. **Colour schemes:** generate `AccentSchemes.kt` + `color-schemes.json`, then write `PaTheme`, `PaExtendedColors` and `ThemePrefs`.
5. **Shapes:** `PaShapes` gets xs 4, s 8, m 12, l 16, li 20, xl 28, full. Add a `groupItemShape(index, count)` helper: first item 20/20/4/4, middle 4, last 4/4/20/20, single 20.
6. **Icons:** import every icon used by the prototype (`grep -o "icon('[a-z_]*'" prototype`) and list them in `icons.txt`.
7. **Do not migrate any screen yet.**
   - Wrap `setContent` in `PaTheme`, but leave the old screens on their old colours. They draw their own backgrounds, so this is safe.
   - Record the C9 baseline.

**Gate R0:**

| ID | Check | How | Pass |
|---|---|---|---|
| G0.1 | Versions recorded | evidence lists BOM, material3, graphics-shapes, robolectric, roborazzi versions | every version is exact (no `+`) |
| G0.2 | Schemes match generator | unit test `AccentSchemesTest`: parse `design/color-schemes.json`, compare every role for 6 accents × 2 modes with `AccentSchemes.kt` | 0 mismatches |
| G0.3 | Contrast | unit test `ContrastTest`: for each accent × mode, WCAG contrast of `onX`/`X` for primary, secondary, tertiary, error, surface, ask (+containers) | ≥ 4.5 for every pair |
| G0.4 | Prototype in sync | `node -e` script compares the prototype's `SCHEMES` with `color-schemes.json` | identical |
| G0.5 | Harmonize port | `HarmonizeTest` against 5 known pairs taken from Material Color Utilities | exact hex match |
| G0.6 | Theme prefs | `ThemePrefsTest`: default SYSTEM/SPRUCE; round-trip; unknown stored value falls back | pass |
| G0.7 | Group shape helper | `PaShapesTest` for counts 1, 2, 3, 5 | first/middle/last radii correct |
| G0.8 | Roborazzi harness | one `PaThemeSwatchScreenshotTest` that renders all roles for spruce light/dark, recorded and verified | `verifyRoborazziDebug` exit 0 |
| G0.9 | APK size | `ls -l app-debug.apk` before/after | growth ≤ 2.5 MB (fonts + icons). Explain anything over. |
| G0.10 | No visual change yet | emulator screenshot of Home/Settings vs main | identical apart from status bar |
| C1–C9 | common | | |

### R1: App shell and navigation

**Scope:** `MainActivity.kt`, `ui/nav/*`, `ui/shell/*` (new), `NavIcons.kt` (deleted or kept for old screens), tests.

**Behaviour** (design-system-m3 §6):
- **Tabs:** Agents, Asks, Memory, Settings, shown in a `ShortNavigationBar` with labels always visible.
  - The Asks badge shows the pending count, using ask colours.
  - Selecting the current tab pops it to its root.
- **Pushed destinations** (no nav bar): Node, Chat(agentId), AgentSettings(agentId, from), and in later phases Usage and Jobs.
  - Back pops one level.
  - From a tab root, Back follows the Android default (exit).
- **Edge-to-edge:** `enableEdgeToEdge()`. Insets are handled by the top bar, nav bar and composer.
- **Shell hosts:** a snackbar host and a single modal sheet slot.
- **Restyling:** none yet. Existing screens render inside the new shell with their old look, except the shell chrome itself: top bars stay per screen and the nav bar is new.

**Gate R1:**

| ID | Check | How | Pass |
|---|---|---|---|
| G1.1 | Reducer | `NavStateTest`: ≥ 15 cases covering tab switch, reselect pops, push/pop, back at root returns `Exit`, chat→agent settings→back returns to chat, settings→agent settings→back returns to settings tab, process-restore round-trip (`toBundle`/`fromBundle`) | pass |
| G1.2 | No Node tab | `TABS.size == 4` test; Node reachable only via `NavEvent.OpenNode` | pass |
| G1.3 | Nav screenshots | Roborazzi: nav bar for each selected tab, badge 0 / 3 / 12, light + dark, spruce + rose | baselines committed |
| G1.4 | Semantics | Robolectric compose test: each nav item has role Tab, selected state, a label, and a content description that includes the pending count | pass |
| G1.5 | Emulator | switch tabs, reselect, open chat and back, rotate on chat (state kept), process death via `adb shell am kill` while in background, then reopen (destination kept) | all as expected; screenshots |
| G1.6 | Insets | 3-button and gesture navigation modes, keyboard open in chat | nothing hidden behind system bars |

### R2: Component library and node shape

**Scope:** `ui/components/*` (new), `ui/theme/*` (minor), tests. **No screen changes.**

**Components** (the API is a suggestion; keep it small):
- **Lists and groups:**
  - `PaListGroup { items }` applies `groupItemShape` and 2 dp gaps;
  - `PaListItem(headline, supporting, meta, leading, trailing, onClick, enabled)`;
  - `PaSwitchItem` (the whole row toggles; the switch has role Switch).
- `SectionHeader`.
- **Buttons:**
  - `PaButtonGroup(options, selected, onSelect)`, with a fallback to a custom Row of `ToggleButton`s if `ButtonGroup` isn't available;
  - `PaButton(kind = Filled|Tonal|Outlined|Text|Danger|DangerOutlined|Ask)`, using `ButtonDefaults.shapes()` for the press morph.
- **Cards:** `AskCard(ask, actions)` (tiers ext/write/del, colours per §3 of design-system-m3).
- `EmptyState(shape, title, body, action)`.
- `FloatingSaveBar(visible, onDiscard, onSave)` (`HorizontalFloatingToolbar`).
- `WavyProgress`.
- **NodeShape:**
  - `NodeShape(state: LifeState, size)` morphs between `MaterialShapes` Circle → Cookie9Sided → Sunny → Clover4Leaf → soft scallop. Use the closest stock shape, or a `RoundedPolygon.star` with 6 points and 0.97 inner radius.
  - It uses `Morph` driven by `animateFloatAsState(spring(dampingRatio = 0.6f, stiffness = 200f))`.
  - It rotates while waking (2.4 s/turn) and while active (14 s/turn).
  - It is static under reduced motion (`Settings.Global.ANIMATOR_DURATION_SCALE == 0`).
- `StatusDot` + text: a dot never appears alone.

**Gate R2:**

| ID | Check | How | Pass |
|---|---|---|---|
| G2.1 | Component screenshots | Roborazzi gallery test: every component × {light, dark} × {spruce, ocean}; list groups of 1/2/3/5; disabled states; long text (2-line clamp) | baselines committed; verifier compares against the prototype |
| G2.2 | NodeShape mapping | unit test: state → shape id and fill role; reduced motion → no rotation | pass |
| G2.3 | Morph sanity | Roborazzi captures the shape at progress 0, 0.5 and 1 for each transition | no self-intersections visible; verifier signs off |
| G2.4 | Touch targets | compose test: every interactive component's bounds ≥ 48×48 dp (`assertTouchHeightIsEqualTo` / `minimumInteractiveComponentSize`) | pass |
| G2.5 | Roles | Switch → Role.Switch; group options → Role.RadioButton + selected; chips → toggleable state | pass |
| G2.6 | Font scale | gallery at fontScale 2.0 | no clipping. Text wraps or ellipsizes as specified. |

### R3: Agents (Home) and Node

**Scope:** `ui/HomeScreen.kt`, `ui/InboxComponents.kt`, `ui/NodeScreen.kt`, `ui/HealthScreen.kt`, `ui/UsageScreen.kt`, `ui/JobsScreen.kt` (restyle only), new `ui/home/*`, nav wiring, tests.

**Behaviour:**
- **Large top bar** "Agents".
- **Node card:**
  - shows NodeShape (64 dp), the state label and a detail line:
    - Asleep: "Next wake at HH:MM for <job>" (from `schedule.sync`);
    - Working: "<job>, step x of y";
    - Idle: "Last run at …";
  - tapping it opens Node.
- **Top ask card:**
  - shows the first pending ask from the R4 queue. Until R4 merges, use the current single request.
  - For non-destructive asks, it offers Approve / Decline / Review in place. Destructive asks show "Review in Asks".
- **Conversations:**
  - one grouped list: avatar 40 dp (12 dp radius), name, last message (1 line), time, and an ask count badge;
  - no chevrons.
- **New chat:** an ExtendedFAB "New chat" opens a sheet listing agents plus "Create an agent". Picking an agent calls `sessions.create` and opens the chat.
- **Node screen** (pushed):
  - NodeShape 176 dp, a display-size state label and a detail line (live countdown while asleep);
  - primary actions per state, as in the prototype;
  - wake plan bars (from `schedule.sync`), or steps while waking/working;
  - a "This phone" group from `health.query`;
  - **two new rows: "Spending" → Usage, "Scheduled jobs" → Jobs.** Both are restyled pushed screens, so the orphan screens become reachable.
  - `health.pause_all` stays reachable here as "Pause all agents", with a confirm step.

**Gate R3:**

| ID | Check | How | Pass |
|---|---|---|---|
| G3.1 | Presentation logic | `HomePresentationTest`: detail line per life state; badge counts; top-ask selection order (ext with expiry first, then oldest); "Review in Asks" for del | pass |
| G3.2 | Existing tests | `ConversationPresentationTest`, `InboxFormattingTest`, `JobsViewModelTest`, `UsageAndHealthUiStateTest` | pass unchanged |
| G3.3 | Screenshots | Home: asleep, no asks, 1 ask, 3 asks, 0 agents (empty state "Create your first agent"), long names; Node: all 5 states; Usage; Jobs; light/dark | baselines committed; verifier compares against prototype 01/02 |
| G3.4 | Emulator | approve from Home → ask disappears everywhere, badge updates; wake from Node → shape morphs → working; Spending/Jobs open and back | screenshots + a 10 s screen recording of the morph (`adb shell screenrecord`) |
| G3.5 | Reduced motion | `adb shell settings put global animator_duration_scale 0`, then open Node while waking | the shape doesn't rotate; reset the setting afterwards |

### R4: Asks queue, inline answering and Undo

**Scope:** runtime `src/bridge/index.ts` (+ approval manager if needed) and its tests; Android `ui/AsksScreen.kt`, new `ui/asks/*`, `AgentViewModel` / `ChatViewModel` where approvals are consumed, a new `ApprovalQueue`, tests.

**Runtime:**
- **New RPC `approvals.list`:**
  - returns `{approvals:[{approvalId, agentId, sessionId, toolName, riskTier, title, summary, payloadPreview, createdAt, expiresAt}]}` for **pending** approvals;
  - the client calls it on connect and on `chat.resync`;
  - unit + integration tests: empty list, 3 pending, expired ones excluded, decided ones excluded.
- **New RPC `approvals.recent {limit}`:** returns the last N decisions from the audit log, with the payload hash only and never the payload. If the audit table can't support it, make it session-local and say so.

**Android:**
- **`ApprovalQueue`:**
  - a pure Kotlin class;
  - it merges `approval.request` pushes with `approvals.list` snapshots, de-duplicates by id, drops entries on `approval.decided` / `approval.expired`, and orders them by the R3 rule.
- **Asks screen:**
  - a large title;
  - cards by tier: ext = ask-container, write = surface, del = error-container;
  - expiry is shown as "Expires in N min" and updated each minute;
  - a "Recent decisions" group;
  - a "How asking works" card that links to Settings › Agents.
- **Destructive asks:** two steps in place. Approve (outlined error) becomes "Confirm delete" (filled error). It disarms after 5 s or when another card is touched.
- **Deferred decline with Undo:**
  - Decline removes the card locally and shows the snackbar "Declined. The agent was told." with **Undo** for 5 s.
  - `approval.decide{rejected}` is sent **when the snackbar is dismissed or times out**, not before.
  - If the ask expires within 10 s, send immediately and offer no Undo.
  - If the app goes to the background during the window, send immediately (`onStop`).
- **Approve** is sent immediately and has no Undo, because sends can't be undone.

**Gate R4:**

| ID | Check | How | Pass |
|---|---|---|---|
| G4.1 | Runtime RPC tests | `npm test` includes the new `approvals.list` / `approvals.recent` cases | pass; count goes up |
| G4.2 | Queue logic | `ApprovalQueueTest` ≥ 12 cases: merge, de-duplicate, decided/expired removal, ordering, reconnect snapshot replacing stale entries | pass |
| G4.3 | Deferred decline | `DeferredDeclineTest` with a fake clock: undo within 5 s sends nothing; timeout sends exactly one `approval.decide`; near-expiry sends immediately; `onStop` flushes | pass |
| G4.4 | Two-step | compose test: one tap on a destructive Approve does **not** send; Confirm sends; it auto-disarms after 5 s | pass |
| G4.5 | E2E | emulator with a real runtime: trigger 3 asks with the bridge `tool_call` test frame (same pattern as `docs/browser-automation-implementation-spec.md` §9 on PR #23); approve one from Home, decline + undo one, decline one (let it time out), confirm-delete one; then kill and reopen the app (the queue reloads from `approvals.list`) | final state matches; runtime audit shows exactly the decisions made |
| G4.6 | Screenshots | Asks: 0, 1 of each tier, 3 mixed, armed destructive, snackbar with Undo; light/dark | baselines committed |

### R5: Chat

**Scope:** `ui/ChatScreen.kt`, `ui/ChatComponents.kt`, `ui/SessionSwitcherSheet.kt`, `ui/blocks/*` and `ui/markdown/MarkdownContent.kt` (colours and type only), tests.

**Behaviour:**
- **Header:** back, then avatar + name + status ("Needs you" / "Working" / the life state, with a dot), then an overflow menu.
  - **Tapping the name opens Agent settings** (it uses the old profile screen until R8b).
- **Overflow sheet:**
  - "Agent settings";
  - "Pin to Home" / "Unpin";
  - Sessions as a radio list;
  - a "New session" button.
- **Messages:**
  - user bubbles use primary-container with radius 20/20/4/20;
  - agent messages have no bubble: a small avatar and name line, then the body at 15/23;
  - tool calls render as activity rows (icon + plain sentence + result);
  - code, table and artifact blocks keep their behaviour and get the new colours;
  - inline ask cards use R2 `AskCard` with the R4 actions.
- **Suggestion chips** (horizontal, scrollable).
- **Composer:**
  - a 52 dp pill with an attach icon button, the input and a filled send button;
  - while asleep, a hint reads "The node is asleep. Sending a message wakes it.";
  - after sending while asleep, a snackbar says "Your message woke the node."

**Gate R5:**

| ID | Check | How | Pass |
|---|---|---|---|
| G5.1 | Existing tests | `ChatViewModelTest`, `ChatUiStateTest`, `ChatLayoutStateTest`, markdown tests | pass unchanged |
| G5.2 | Screenshots | chat: empty, long thread, typing, inline ask, code block, table, very long word, RTL text sample; light/dark | baselines committed |
| G5.3 | Emulator | send while asleep (hint → snackbar → reply); tap name → agent settings → back to the same scroll position; session switch; 200% font with the keyboard open | as expected |
| G5.4 | Performance | stream a 2,000-token reply (existing markdown perf path) and capture `adb shell dumpsys gfxinfo com.pocketagents` | janky frames ≤ main baseline + 5 percentage points |

### R6: Memory

**Scope:** `ui/NotesScreen.kt`, `ui/NotesViewModel.kt` (only if needed), tests.

**Behaviour:**
- docked search bar;
- filter chips for the current project vs all memory (maps to `notes.search` scope; if the RPC has no scope parameter, record it as a runtime follow-up and filter client-side by path prefix);
- a grouped list with 2-line titles, a mono path, relative age, and a trailing pin toggle;
- a "No notes match" empty state with "Clear search";
- a stale-notes card, only when the runtime reports any (otherwise hidden);
- a "Stored on this phone" group;
- a "New note" FAB that opens the existing editor.

**Gate R6:**

| ID | Check | How | Pass |
|---|---|---|---|
| G6.1 | Existing tests | `NotesViewModelTest`, `NotesUiStateTest` | pass unchanged |
| G6.2 | Screenshots | default, searching with results, no match, pinned items, editor; light/dark | baselines committed |
| G6.3 | Emulator | search, pin/unpin persists after restart, new note saved and searchable | as expected |

### R7: Settings General

**Entry criteria:** none beyond R1/R2. Owner decision (2026-11-05): the uncommitted Settings work in the owner's main checkout is **skipped**. Build R7 from `main` and do not copy, port or wait for it. Leave that checkout untouched.

**Scope:** `ui/SettingsScreen.kt`, `ui/SettingsModels.kt`, `ui/SettingsViewModel.kt`, `ui/KeySettingsDialog.kt` (replaced by a page), `ui/settings/*`, tests.

**Behaviour:**
- **Settings root:** a large title and primary tabs (General, Skills, MCP, Agents).
  - Until R8b, Skills/MCP/Agents show a short placeholder with a link to the current screens.
  - Hide those tabs behind a debug flag if the owner prefers.
- **General → Appearance:**
  - a Theme button group (System/Light/Dark);
  - accent swatches (6 + Wallpaper);
  - changes apply instantly, without restarting the activity.
- **Models:**
  - Providers lists all 6 with their key state. A provider page has "Check and save" and a two-step remove, and the key is cleared from the field immediately.
  - The Model groups editor is compact: ↑/↓ icon buttons, a "No key" tag, Save order / Reset to default.
- **Capabilities:**
  - Built-in tools list each tool with a switch (unsupported ones are disabled and give the reason) and a config page;
  - plus rows that jump to the Skills and MCP tabs.
- **System:** connection status, Diagnostics (`health.query`) and version.

**Gate R7:**

| ID | Check | How | Pass |
|---|---|---|---|
| G7.1 | Existing tests | `SettingsViewModelTest` as on `main` | pass, with changes only where this phase lists them |
| G7.2 | Theme switching | compose test: picking Dark recomposes with dark scheme roles; picking Rose changes `colorScheme.primary` to the generated value; the choice persists (ThemePrefs) | pass |
| G7.3 | Key hygiene | test: after "Check and save" the field is empty, and no key string appears in any `UiState` `toString()` | pass |
| G7.4 | Screenshots | General in light/dark × 3 accents; provider page with/without key; group editor; tools; diagnostics | baselines committed |
| G7.5 | Emulator | switch theme and accent, kill the app, reopen: the choice is kept and nothing flashes on cold start (screen recording of the first 2 s) | as expected |

### R8a: Runtime for skills and MCP

**Scope:** `runtime/src/skills/*`, `runtime/src/mcp/*`, `runtime/src/bridge/index.ts`, migrations, `shared/types/frames.ts`, tests and fixtures.

Implement `settings-skills-mcp-spec.md` §6 in full. Additional engineering rules:
- **Fetching:**
  - HTTPS only, with a 10 s timeout, 256 KB per SKILL.md and 50 skills per repo.
  - Resolve GitHub through the REST tree API **at a resolved commit SHA**, and store the SHA.
  - Every network call goes through an injectable `fetch` so tests run offline.
- **Directory adapters:** skills.sh, GitHub, raw and ClawHub, each in its own module.
  - Each one has a fixture test.
  - Verify the ClawHub URL shape against the live site once and record the evidence. If it can't be verified, ship without ClawHub and say so.
- **MCP remote client:**
  - Streamable HTTP first, falling back to SSE;
  - `initialize`, `tools/list` and `tools/call`;
  - per-call timeout of 30 s, keeping the existing `OUTCOME_UNKNOWN` semantics;
  - tool risk comes from `annotations.readOnlyHint === true` (read); anything else is write. Fail closed.
- **Gateway:** MCP write tools are registered as external, so they always ask. Add a test that `accept` mode still asks for them.
- **Per-agent MCP:** `agent_mcp` gets a `tools_json` column (migration). Add the RPCs `mcp.attach/detach/listForAgent`.
- **Secrets:**
  - tokens are stored as `${SECRET:<server>_token}`;
  - `mcp.list` never returns the secret, only `hasToken`;
  - deleting a server deletes its secret.
- **OAuth:** authorization code + PKCE. The runtime builds the URL and the app opens it in Custom Tabs. Receiving the redirect needs an app deep link, which is R8b's job.

**Gate R8a:**

| ID | Check | How | Pass |
|---|---|---|---|
| G8a.1 | Resolver fixtures | tests for every input row in settings spec §4.1, plus non-HTTPS, oversize, a repo with 0 skills, a repo with 51 skills, and invalid frontmatter | pass |
| G8a.2 | Install atomicity | if install fails after importing 1 of 2 skills, nothing is left behind (transaction) | pass |
| G8a.3 | MCP fixtures | local Streamable HTTP + SSE fixture servers in tests: initialize, list, call, 401, timeout, malformed JSON-RPC | pass |
| G8a.4 | Fail-closed risk | a tool without annotations is write; write + `accept` mode → approval requested | pass |
| G8a.5 | Secret hygiene | `mcp.list` payload never contains token text; delete removes the secret row | pass |
| G8a.6 | Offline suite | `npm test` with networking blocked (`NODE_OPTIONS=--require ./test/block-net.cjs`, a small helper that throws on any socket outside 127.0.0.1) | pass |

### R8b: Settings Skills, MCP and Agents + Agent settings

**Scope:** `ui/settings/skills/*`, `ui/settings/mcp/*`, `ui/agents/*` (new), deletion of `AgentProfileScreen.kt` / `AgentConfigPanel.kt` / `AgentScreen.kt` once they are replaced, `AgentViewModel.kt`, `AndroidManifest.xml` (OAuth redirect deep link), tests.

**Behaviour:** everything in settings-skills-mcp-spec §2–§5, with the visuals from the prototype.
- **Agent settings is a draft:**
  - `AgentDraft` (pure Kotlin) holds the snapshot and the current state, and computes `dirty` and the minimal diff;
  - Save sends one `agents.update` plus the attach/detach diffs. On partial failure it shows an error, keeps the draft and rolls back nothing silently;
  - Back while dirty shows a snackbar and does not leave;
  - changes committed from Settings during a draft are folded into the snapshot (prototype `commitAgentField` semantics).
- **Migration:**
  - the old per-agent "skill" toggles that were really tools (`web.search`, `shell.exec`, …) are migrated **once** into `config.tools[]`;
  - the migration is idempotent and lives in the runtime if possible, otherwise in a one-time Android step guarded by a pref.

**Gate R8b:**

| ID | Check | How | Pass |
|---|---|---|---|
| G8b.1 | Draft logic | `AgentDraftTest` ≥ 15 cases: dirty detection, discard, diff minimality, fold-in from Settings, partial failure keeps the draft | pass |
| G8b.2 | Link parsing (client) | `SkillLinkTest`, `McpLinkTest` mirror the prototype parsers; client-side rejection of http and garbage | pass |
| G8b.3 | Migration | test: old toggle state → `tools[]`; running twice is a no-op | pass |
| G8b.4 | Screenshots | every page in settings spec §5 (empty/loading/error/other) in light/dark | baselines committed |
| G8b.5 | E2E | emulator + fixture servers on the host (forwarded with `adb reverse`): install 2 skills from a fixture repo for 2 agents; disable one globally and check the agent switches go disabled; add an MCP fixture server with a token, test it, attach it, give an agent a write tool; trigger that tool in ACCEPT mode and check it **asks** | as expected; evidence includes the runtime audit lines |
| G8b.6 | Deep link | the OAuth redirect returns to the right MCP page, and an invalid `state` is rejected | pass |
| G8b.7 | Dead code | the old profile/config files are deleted; `rg "AgentConfigPanel\|AgentProfileScreen"` finds nothing | pass |

### R9: Cleanup, accessibility and performance

**Scope:** whole app; no new features.

**Steps:**
- Delete the old tokens and fonts: `Color*` and `Instrument*` in Theme.kt, the Doto / Space Grotesk / JetBrains Mono TTFs, and `NavIcons.kt` if unused.
- Run a full a11y pass and a performance pass.
- Update `design/design-system.md` (mark it archived), `tracker.md` and `memory.md`.

**Gate R9:**

| ID | Check | How | Pass |
|---|---|---|---|
| G9.1 | Old tokens gone | `rg -n "InstrumentMono\|InstrumentSans\|InstrumentReadout\|Color(Screen\|Paper\|Inset\|Line\|Orange)" android/app/src/main` | 0 hits |
| G9.2 | Full screenshot matrix | Roborazzi: every screen state × light/dark × spruce/rose/wallpaper-fallback × fontScale 1.0/2.0 | all verified |
| G9.3 | TalkBack | emulator with TalkBack: each tab root, chat, Asks, Agent settings. Focus order is logical, every control is announced with its role and state, and status words are announced | the verifier writes a pass/fail per screen |
| G9.4 | Narrow + large | `adb shell wm size 720x1520` + density 320 (≈ 360 dp), plus a tablet-width check (`wm size 1600x2560`) | no clipping or overlap. Restore with `wm size reset; wm density reset`. |
| G9.5 | Performance | cold start (`adb shell am start -W`) ≤ main + 10 %; Home scroll janky frames ≤ 5 %; C9 memory budget | pass |
| G9.6 | APK size | total growth since R0 baseline ≤ 4 MB, with the reasons listed | pass |
| G9.7 | Walkthrough | `docs/ui-renovation/walkthrough.md`: one screenshot per screen in final form, linked from the PR | present |

## 6. Out of scope

- Tablet and foldable layouts. Only "no breakage" is checked, in G9.4.
- Browser automation UI (browser spec B4).
- Agent creation. The "Create an agent" entry shows "Coming soon" unless a separate spec lands.
- Notifications restyle.

## 7. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Expressive APIs are experimental or alpha and may change | Wrap each one in our own component (R2). One file changes on upgrade. Fallbacks are documented in R2. |
| Roborazzi baselines are flaky across machines | Record on CI's Linux image only and verify locally with the tolerance set in R0. Don't record on macOS. |
| Fonts increase `:main` memory | Variable font, loaded once. C9 gate on every phase. |
| The owner's uncommitted Settings work in the main checkout | Skipped by owner decision. Work only in worktrees from `main` and never touch that checkout. |
| The emulator crashes on this host (Vulkan) | §8 flags. Roborazzi screenshots are the primary visual gate, and the emulator is used for behaviour only. |
| Deferred decline loses a decision if the process dies inside 5 s | Flush on `onStop`. A cold process with an unsent decline: the ask is still pending at the runtime and shows again, which is safe. |

## 8. Environment procedure (this repo, this host)

- **New worktree:**
  - copy `android/app/src/main/jniLibs` from the main checkout and run `cmp` on `libnode.so`; a copy made while the disk is full ends up truncated;
  - copy `android/local.properties`;
  - symlink `node_modules`;
  - run `(cd runtime && npm run build)` before `assembleDebug`.
- **JDK:** `JAVA_HOME=/opt/homebrew/opt/openjdk@21`.
- **Disk:** check `df -h` before starting the emulator. It needs ≥ 10 GB free. Start it with `-no-snapshot` so it doesn't write multi-GB snapshots.
- **Emulator** (headless, avoids the host Vulkan crash):
  ```
  emulator -avd test_arm64 -no-window -no-snapshot -no-audio -no-boot-anim -gpu swiftshader_indirect -feature -Vulkan
  ```
  Then wait for `sys.boot_completed`. For phone-sized shots, use `adb shell wm size 1080x2400; adb shell wm density 420`, and **always restore** with `wm size reset; wm density reset` before finishing.
- **Bridge debug:**
  ```
  adb shell run-as com.pocketagents cat files/bridge_auth.json
  adb forward tcp:18787 tcp:8787
  ```
  Remove the forward afterwards (`adb forward --remove-all`).
- **Never stop an emulator another session started** (AGENTS.md).
