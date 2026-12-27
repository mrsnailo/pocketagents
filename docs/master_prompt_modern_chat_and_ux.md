# Master Implementation Prompt: Modern Chat, Configurable Agent Personas, Modular Skills & Direction A Native UX

```text
Implement the PocketAgents Android Production-Readiness UI/UX Remediation, Modern Chat, and Configurable Agent Persona & Skills system.

Work strictly in repository application code, tests, and requested repository documentation.
Do not read or execute external agent skills or files under ~/.claude/, ~/.agents/, .claude/skills/, or agents/. Do not modify agents/openai.yaml.

Read repository AGENTS.md, the canonical PRD (PocketAgents On-Phone Agent Server — System Design & PRD.md), design/design-system.md, and design/PocketAgents — Mobile UI Prototype.html.

Actual Android source paths:
  android/app/src/main/java/com/pocketagents/MainActivity.kt
  android/app/src/main/java/com/pocketagents/ui/*.kt
  android/app/src/main/java/com/pocketagents/ui/theme/Theme.kt
  android/app/src/main/java/com/pocketagents/ui/components/*.kt
Runtime bridge & database paths:
  runtime/src/bridge/index.ts
  runtime/src/db/migrations/global/0001_global.sql

Maintain native Kotlin/Compose, Material 3, the two-process architecture, loopback bridge authentication, approvals, and mocked LLM tests.

---

### Core Product Decisions & Architecture

1. **Navigation & Native Back Behavior (P0)**:
   - Chat is the primary launch destination and root Back destination.
   - Use `androidx.activity.compose.BackHandler`: pressing Back on any secondary tab (HOME, ASKS, MEMORY, AGENT) returns to CHAT.
   - If an IME keyboard, sheet, menu, dialog, or note editor is open, pressing Back dismisses the local UI first before navigating.
   - Only pressing Back while on the root CHAT screen delegates to Android system back (minimizing/closing the app).
   - Smooth `AnimatedContent` for tab transitions using tab index order direction (`slideIntoContainer` / `slideOutOfContainer` + subtle crossfade).

2. **Direction A "Instrument Panel" Navigation Bar**:
   - Implement the canonical 5 bottom tabs: `HOME`, `CHAT`, `ASKS`, `MEMORY`, `AGENT`.
   - Typography: 12sp monospaced uppercase labels (`HOME`, `CHAT`, etc.).
   - Visual tokens: Screen `#101311`, Inset `#191D18`, Rule `#2A2F29`, Text `#F2F0E9`, Muted `#9AA197`, Active Green `#5FAE74`, Working Amber `#D9A43B`, Human Decision Orange `#FF5A1F`, Error Red `#E0604C`.
   - Active tab displays an inset background pill and status LED dot.
   - Real badge count pills on `ASKS` reflecting actual pending approvals waiting for human decision.

3. **Modern Chat Experience (`ChatScreen.kt`)**:
   - **Header & Active Identity**: Tappable header chip showing active agent's Avatar glyph + Name + LED status dot (`[⚡ LEAD GEN ▼] ● ACTIVE`). Tapping opens quick agent switch or config.
   - **Message Bubbles**:
     - *User*: Right-aligned dark inset bubble (`#191D18`) with 1dp border (`#2A2F29`), timestamp tag (`YOU · 00:24`).
     - *Agent*: Left-aligned with the agent's custom Avatar badge, name, and status LED.
     - *Markdown & Code Blocks*: Clean monospace rendering for code snippets with a 1-tap "COPY" button.
   - **In-Line Tool Badges**: Render tool calls in real time (e.g. `[🔍 web.search: "query"] → 3 results`), expandable for inspecting tool inputs/outputs.
   - **In-Line Action & Approval Cards (`askcard`)**: When an agent requests a side effect, render an interactive card in the chat flow with risk level, preview, expiry countdown, and immediate `APPROVE` / `DECLINE` buttons.
   - **Live Token Streaming**: Blinking terminal cursor indicator during SSE streaming. Bottom-following scroll that automatically pauses if the user manually scrolls up, with a "Jump to Latest" chip.
   - **Composer**: Empty-state quick starter chips (`[System Health]`, `[Inspect Memory]`, `[Schedule Backup]`, `[Run CLI Agent]`). Multiline auto-expanding text field (1-6 lines) with `WindowInsets.ime` padding so the keyboard never occludes input. Hoist draft text in ViewModel so drafts survive tab switches.

4. **Configurable Agent Personas, Avatars & Modular Skills (`AgentScreen.kt` / Agent Tab)**:
   - Connect directly to the SQLite `agents` and `agent_skills` tables in runtime:
     - **Free Avatar Provider API (DiceBear)**:
       - Integrate **DiceBear API** (`https://api.dicebear.com/9.x/`), the #1 open-source, 100% free avatar generator (MIT licensed, zero API key required).
       - Supported Styles for AI Agents:
         - `bottts-neutral` / `bottts`: Sleek, expressive robot avatars (tailor-made for AI agents)
         - `shapes`: Minimalist Bauhaus abstract geometric art
         - `pixel-art`: Cyber retro 8-bit sprites
         - `identicon`: Algorithmic cryptographic terminal hashes
       - URL Pattern: `https://api.dicebear.com/9.x/{style}/png?seed={agentIdOrName}&size=128`
       - Android Image Loading: Add `io.coil-kt:coil-compose:2.7.0` to `android/app/build.gradle.kts` for asynchronous cached image loading with placeholder and error fallbacks.
       - Offline Fallback: If network is offline or loading fails, fall back to the native procedural glyph badge (`⚡`, `◈`, `⬡`, `⚙`, `🤖`) with custom accent color background.
     - **Persona / Base System Prompt Editor**: Expandable monospace editor to configure agent instructions, tone, and boundaries (stored in `agents.instructions`). Includes 1-tap preset templates ("Default Assistant", "Lead Gen", "Adversarial Reviewer", "Research Scout").
     - **Modular Skills Matrix**: Toggleable skills attached to the agent (updating `agent_skills`):
       - `Web Search` (`web_search`)
       - `Shell Execution` (`shell_exec` / Termux sandbox)
       - `Device Health` (`device_health`)
       - `Memory Search` (`memory_search`)
       - `CLI Agent Adapter` (`opencode` / `kilo`)
     - **Model & Policy Controls**: Model selector (Gemini 3.5 Flash Lite, Claude 3.7 Sonnet, GPT-4o, CLI agent) and Approval Mode chips (`PLAN ONLY`, `ACCEPT EDITS`, `ASK FIRST`).
   - Ensure `ChatScreen` dispatches messages with the authoritative `selectedAgent.id`, not hardcoded `DEFAULT_AGENT_ID`.

5. **Structural Bug Fixes on Secondary Screens**:
   - **`NotesScreen.kt` / Memory**: Fix outer `Column` which closes prematurely before the notes list and editor. Use a constrained weighted layout (`weight(1f)` for list), wrap tag chips, and distinguish empty vs search vs error states.
   - **`JobsScreen.kt`**: Fix `JobEditor` which permanently renders `DropdownMenu(expanded = true)`. Convert epoch ms to local date/time (`yyyy-MM-dd HH:mm`). Add confirmation dialog for job deletion.
   - **`HealthScreen.kt`**: Replace nested clickable rows with a single semantic pause switch, display actual supervisor/Node 24 lifecycle and crash history.

---

### Implementation Milestones

#### Milestone 1: Navigation Shell, BackHandler & Tab Transitions
- In `MainActivity.kt`, wrap screens in an App Shell.
- Implement `BackHandler`:
  ```kotlin
  val isRootScreen = selectedScreen == Screen.Chat
  BackHandler(!isRootScreen) {
      selectedScreen = Screen.Chat
  }
  ```
- Implement `AnimatedContent` for tab navigation with horizontal slide transition based on tab index comparison.
- Replace generic button row with `InstrumentPanelNavBar` (`HOME`, `CHAT`, `ASKS`, `MEMORY`, `AGENT`) with status LEDs and real badge counts on `ASKS`.

#### Milestone 2: Modern Chat UI & Streaming Ergonomics
- Update `ChatScreen.kt` message bubbles with agent avatar badge and distinct user/agent styling.
- Add code block styling with copy button.
- Add in-line `ApprovalCard` inside the message list for live approvals.
- Implement auto-scroll bottom follow with manual scroll-up detection using `LazyListState`.
- Hoist composer text state into `ChatViewModel` so drafts persist across tab navigation.
- Add `WindowInsets.ime` padding to the bottom composer.
- Add 4 starter chips when the conversation history is empty.
- Ensure `onSend` uses the active agent's ID.

#### Milestone 3: Configurable Agent Persona, Avatar & Skills
- Add `implementation("io.coil-kt:coil-compose:2.7.0")` to `android/app/build.gradle.kts`.
- Create or enhance `AgentConfigScreen` / `AgentScreen.kt`:
  - Agent switcher (switch between configured agents).
  - DiceBear Avatar picker with style selector (`bottts-neutral`, `shapes`, `pixel-art`, `identicon`) + live seed preview using Coil's `AsyncImage` with an offline glyph fallback.
  - Persona / Base Prompt editor with preset buttons.
  - Skills matrix toggles connected to `agent_skills` via bridge.
  - Approval mode selector (`PLAN ONLY`, `ACCEPT EDITS`, `ASK FIRST`).
- Wire bridge RPCs in `runtime/src/bridge/index.ts` to fetch and update agent details and skill attachments.

#### Milestone 4: Secondary Screens & Dialog Refinements
- Fix `NotesScreen.kt` layout hierarchy (ensure list and detail view are inside the layout).
- Fix `JobsScreen.kt` DropdownMenu and format epoch ms timestamps to local time.
- Refactor `KeySettingsDialog.kt`: show provider capability status, hide/reveal keys, test connection before save.

---

### Verification & Quality Gates

1. Run automated test suites:
   ```bash
   cd runtime && npm run build && npm test
   cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew test assembleDebug
   ```
2. Verify on Android Emulator (`emulator-5554`):
   - Install fresh APK: `adb -s emulator-5554 install -r app/build/outputs/apk/debug/app-debug.apk`
   - Test Back button on secondary screens (verify it navigates back to Chat without closing app).
   - Test animated tab transitions.
   - Test Chat with live streaming, starter chips, and composer IME padding.
   - Test switching agent avatar, editing base prompt, and toggling skills.
   - Capture distinct screenshots of each screen to `docs/ux_audit/` proving the fix.
3. Update `tracker.md` and `memory.md` with completed milestones.
4. Commit with conventional commit messages (`feat(ui): ...`, `fix(nav): ...`). Do not merge PR #1.
```
