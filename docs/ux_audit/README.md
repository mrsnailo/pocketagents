# Direction A Android UX audit — 2026-11-02

Responsive Compose pass on `feature/cli-agent-opencode-kilo`, verified on `emulator-5554` (API 35, physical 320 × 640 px, density 160). The requested horizontal LED/label tabs and exact colors take precedence over the canonical HTML's older stacked tabs.

## Changes

- Five weighted navigation cells, 48dp minimum targets, 5dp LEDs, one-line labels, active inset borders, and an orange pending-count badge. Labels adapt when increased font scaling would otherwise overflow a cell.
- Tab content swaps directly; removing the default animated transition avoids showing the old screen after selecting a new tab under emulator load.
- One shell-owned chat connection and draft state survive tab changes. The identity button opens Agent. ASKS now displays the chat approval request and shares its decision handlers instead of opening Jobs.
- Chat starter prompts scroll horizontally and populate the draft; the multiline composer has one hairline border. Agent avatars use DiceBear with a deterministic seeded pixel fallback. User bubbles use the requested inset colors. Code blocks scroll horizontally and retain a copy action with a 48dp target.
- Agent content scrolls through the save footer; style, persona and approval selectors wrap. Agent names scroll horizontally. Skills use labeled switches with Direction A colors. Empty catalogue state explicitly describes the local preview and disables saving.
- Memory uses the shared fonts, paper action, inset search, and a bounded list. Local note details/editors handle Back before root navigation. Health meters divide available width and the page scrolls; Pause toggles once. Jobs has a bounded schedule list within a scrolling page/editor.
- Space Grotesk and JetBrains Mono were converted from the prototype's embedded WOFF2 assets into bundled static TTFs. Font provenance and licenses are included here.
- Fixed runtime packaging: glob examples inside a Kotlin block comment had opened nested comments, hiding `bundleRuntimeAssets`. Also corrected its `fileContents` input to a Gradle `RegularFile`. The APK's runtime asset now matches `runtime/dist/index.js` byte for byte.
- Agent catalogue fetching now waits for `ready`, opens one connection, loads selected-agent skills, and preserves selection on refresh. A mock WebSocket regression test covers handshake timing and refresh behavior.

## Validation

- `cd runtime && npm run build && npm test`: **272 passed**, zero failures/skips.
- `cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew test assembleDebug`: **149 debug + 149 release unit tests passed**, zero failures/skips; debug APK built.
- Installed with `adb -s emulator-5554 install -r`, launched `com.pocketagents/.MainActivity`.
- Debug APK: **79,148,473 bytes**, below the repository's 80,000,000-byte limit.
- All five tabs visited. At 320dp width, navigation cells measure **59/60dp** (integer rounding) and **48dp high**. UI hierarchy checks confirm every label stays within its cell and the selected tab matches navigation.
- Memory → Back → Chat and Agent → Back → Chat verified. Agent footer reached by scrolling. Normal and **1.5× font scale** checked, including the Agent footer. Original font scale restored.
- Chat identity button → Agent verified. Input focus and the emulator's existing Gboard input toolbar captured. Health details and a 412 × 892 logical viewport are included in the additional checks.

`verification.json` records measured tab bounds and selected states. `verify_emulator.py` reproduces the screenshots and checks on this emulator; start the app on CHAT with its physical 320 × 640 size before running `python3 docs/ux_audit/verify_emulator.py` from the repository root. Automated dumps can fail on this loaded emulator; the recorded checks were completed in segments, and the final required screens were also reviewed visually.

## Screenshots

| Proof | File |
| --- | --- |
| Chat | [01_chat_screen.png](01_chat_screen.png) |
| Home | [02_home_screen.png](02_home_screen.png) |
| Asks | [03_asks_screen.png](03_asks_screen.png) |
| Memory | [04_memory_screen.png](04_memory_screen.png) |
| Agent | [05_agent_screen.png](05_agent_screen.png) |
| Memory Back → Chat | [06_back_to_chat.png](06_back_to_chat.png) |
| Agent Back → Chat | [13_agent_back_to_chat.png](13_agent_back_to_chat.png) |
| Agent footer | [07_agent_controls.png](07_agent_controls.png) |
| Large font Chat | [08_large_font.png](08_large_font.png) |
| Large font Agent | [09_large_font_agent.png](09_large_font_agent.png) |
| Input method | [10_keyboard.png](10_keyboard.png) |
| Health | [11_health.png](11_health.png) |
| Prototype dimensions | [12_prototype_size.png](12_prototype_size.png) |

## Limits of this verification

This is not a certification of complete 1:1 populated-state parity. The runtime catalogue on this emulator has no saved agents. The shell still supplies empty notes and placeholder persistence callbacks; Home has lifecycle information but no connected wake-plan/spend readouts, and its Health snapshot has default telemetry values. Those existing data integrations need separate implementation. Jobs is styled but has no shell destination after correcting ASKS.

No real LLM request or external action was sent. Populated approvals/count badges, successful remote avatar downloads, agent-message/code-copy interactions, and persisted agent/skill changes were not exercised live. Offline avatar rendering and the empty/read-only screen states were exercised. The keyboard capture uses Gboard's floating toolbar; a full docked keyboard was not verified. RSS/cold-start budgets were not measured. A system gesture-monitor ANR occurred during automated swipe testing; the sampled app main thread was idle. See [the diagnostic caveat](emulator-anr.md).
