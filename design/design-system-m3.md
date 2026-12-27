# PocketAgents design system v2: Material 3 Expressive

**Status**: Proposed, owner-directed (2026-11-05).
- It replaces the visual language in `design-system.md` (the "instrument panel" Direction A).
- Behaviour rules in that document still apply: approval tiers, send-while-asleep, a11y floor, sessions.
- `layout-v2-spec.md` navigation is revised in §6.

**Prototype**: `design/PocketAgents — Mobile UI Prototype.html` (build 0.17). Every screen is live, and theme and accent can be switched from the side panel or Settings › General.

**Implementation**: `docs/ui-renovation-implementation-spec.md` (phases R0–R9, each gated by an independent verification agent).
**Built with**:
- Anthropic's `frontend-design` skill (plan → review against brief → build → screenshot critique).
- Material Color Utilities for every colour value.

---

## 1. Brief

- **Product:** PocketAgents runs AI agents on the owner's own Android phone. A supervisor wakes the node on a schedule, agents work, and anything risky waits for the owner.
- **Audience:** one owner, checking in for seconds at a time, often one-handed.
- **Primary job:** see what agents did, answer what they're waiting on, and adjust what they're allowed to do.
- **Owner direction:** Material 3 Expressive. Compact but not cramped. Easy to use, with fewer steps. Dark/light toggle and a choice of accent colour.

## 2. Why the old look was replaced

The frontend-design skill lists the traits of templated design. The v1 instrument panel hit four of them:
- a near-black background with a single acid-green/orange accent;
- tracked ALL-CAPS monospace labels everywhere;
- meta strings joined by middle dots (`A · B · C`);
- hairline-only structure.

Together they made every screen look the same and hard to scan. v2 keeps one idea from v1, a single colour that means "needs you", and drops the rest.

## 3. Tokens

### Colour

- **Source of the roles:**
  - Roles are generated with `@material/material-color-utilities` 0.3.0 (`SchemeTonalSpot`, contrast 0), for light and dark.
  - Nothing is hand-picked except the seeds.
  - On Android 12+ native can also use `dynamicLightColorScheme` / `dynamicDarkColorScheme`, which follow the wallpaper.
- **Accent seeds:**

  | Accent | Seed | Character |
  |---|---|---|
  | Spruce (default) | `#2E6B5B` | calm, growing, "the node is alive" |
  | Ocean | `#2F5F8A` | |
  | Moss | `#5A6B2E` | |
  | Rose | `#8E4A5C` | |
  | Iris | `#4F5B92` | |
  | Slate | `#4A6572` | |

  The stock M3 purple (`#6750A4`) is avoided on purpose: it is the template tell for M3.
- **Ask (custom role):**
  - Seed `#E0892B`, harmonized with each accent (`customColor(..., blend: true)`). This gives the `ask` / `on-ask` / `ask-container` / `on-ask-container` roles.
  - It means one thing only: **an agent is waiting for your decision.** It covers the Asks badge, ask cards, the MCP sign-in dot and the unsaved-changes warning.
  - Destructive actions use `error`.
- **Mode:** System (default), Light or Dark, stored per device.

### Type

- **Family:** Roboto Flex for everything. Its width axis does the expressive work, so no second display face is needed.
- **Roboto Mono** is used only for literal machine text: file paths, tool names, skill ids, URLs and code.

| Role | Size / line | Weight | Width | Use |
|---|---|---|---|---|
| Display | 45/52 | 700 | 125 | Node state ("Asleep") |
| Headline large | 32/40 | 650 | 114 | Top-level screen titles |
| Headline small | 28/34 | 650 | 114 | Agent name in Agent settings |
| Title large | 22/28 | 500–600 | 100–110 | Pushed screen titles, sheet titles |
| Title | 16–18/24 | 500–600 | 100 | List headlines, card titles |
| Body | 14–16/20–24 | 400 | 100 | Supporting text, messages (15/23) |
| Label | 12–14/16–20 | 600 | 100 | Buttons, chips, nav labels, section headers |

- All text is in sentence case, with no all-caps labels.
- Metadata is written as plain phrases ("Built in, 1 agent"), not dot-joined tokens.

### Shape

The radius follows hierarchy, not one value everywhere:
- **Pills** for buttons, search and the composer. Buttons squeeze to 12 px while pressed (shape morph on press).
- **Grouped lists:**
  - outer corners are 20 px and inner corners 4 px;
  - items are separated by 2 px gaps;
  - there are no divider lines.
- **Cards:** 20–28 px. Sheets: 28 px top. FAB: 16 px, which morphs to 28 on press.
- **Avatars:** 12–20 px rounded squares, which round further on hover/press.

### Motion

- **Spatial spring:** `cubic-bezier(.42,1.67,.21,.9)`, 420 ms. Used for things that move or change shape: switch thumbs, button groups, sheets, snackbars, the node shape.
- **Effects:** `cubic-bezier(.2,0,0,1)`, 200 ms, for colour.
- **Reduced motion:** with `prefers-reduced-motion`, all animation and transitions are turned off.

### The one bold element: the node shape

The node's lifecycle is the heartbeat of the product, so it is the only decorative motion. It uses one path family, morphed between states:

| State | Shape | Fill | Motion |
|---|---|---|---|
| Asleep | circle | secondary-container | still |
| Waking up | 9-sided cookie | primary | turning (2.4 s), breathing |
| Working | 8-point sunburst | primary | slow turn (14 s) |
| Idle | 4-leaf clover | tertiary-container | still |
| Going to sleep | soft scallop | secondary-container | still |

It appears on the Home node card (64 dp), the Node screen (176 dp) and the Asks empty state. Native should use `MaterialShapes` (Circle, Cookie9Sided, Sunny, Clover4Leaf) with `Morph` from `androidx.graphics.shapes`.

## 4. Density ("compact, not cramped")

- **List rows:**
  - 56 dp with one line;
  - 72 dp when there is supporting text plus a meta line;
  - 16 dp horizontal padding;
  - 16 dp gap between leading element and text.
- **Spacing:**
  - 16 dp between a group and the next section header;
  - 8–12 dp between related elements.
- **Touch targets:** 48 dp minimum everywhere (icon buttons, switches, checkboxes, ↑/↓). Visible buttons are 40 dp, or 56 dp for the main lifecycle actions.
- **Text:** 12 sp or larger.
- **Chrome:**
  - the top app bar is 64–72 dp and shows a large title only on the tab roots;
  - the navigation bar is 72 dp with labels always shown.

## 5. Components (prototype class → Compose)

| Prototype | Compose (material3 1.4+, expressive) |
|---|---|
| `.tbar.large` / `.tbar` | `LargeFlexibleTopAppBar` / `TopAppBar` |
| `.nav` (4 items, pill indicator, labels) | `ShortNavigationBar` + `ShortNavigationBarItem` |
| `.btn.filled/tonal/outlined/text/danger` | `Button`, `FilledTonalButton`, `OutlinedButton`, `TextButton`, `Button(colors = error)` with `shapes = ButtonDefaults.shapes()` for press morph |
| `.bgroup` | `ButtonGroup` with `ToggleButton` (connected, single select) |
| `.fab` | `ExtendedFloatingActionButton` (medium) |
| `.group > .li` | `ListItem` inside a column with `SegmentedListItem`-style shapes (first/last 20 dp, middle 4 dp) |
| `.sw` | `Switch` with a check icon thumb |
| `.chip` | `FilterChip` / `AssistChip` / `SuggestionChip` |
| `.card`, `.gate` | `Card` / `ElevatedCard` with role colours |
| `.search` | `SearchBar` (docked) |
| `.input` | `OutlinedTextField` |
| `.sheet` | `ModalBottomSheet` |
| `.snack` (with Undo) | `SnackbarHost` + `SnackbarResult.ActionPerformed` |
| `.ftool` | `HorizontalFloatingToolbar` |
| `.wavy` | `LinearWavyProgressIndicator` |
| `progress_activity` in steps / typing | `LoadingIndicator` |
| node shape | custom `Morph` of `MaterialShapes` in a `Canvas` |
| Theme | `MaterialExpressiveTheme(colorScheme, motionScheme = MotionScheme.expressive())` |

Check component names against the material3 version pinned in `android/app/build.gradle.kts` before implementing. Several are `@ExperimentalMaterial3ExpressiveApi`.

## 6. Information architecture and flow changes

**Navigation: four tabs instead of five.** The tabs are Agents, Asks, Memory and Settings.
- **Node moved off the tab bar.** It is now a status card at the top of Agents. The card shows the shape, state and next wake, and tapping it opens the Node screen. Lifecycle is something you glance at; you don't go there to work.
- **Chat stays a pushed screen** with no tab bar, as in layout-v2.

| Task | Before | After |
|---|---|---|
| Answer the most urgent ask | Home → Asks → Approve (or Chat) | Approve or decline right on the Home card. Destructive asks route to Asks for the two-step confirm |
| Undo a decline | not possible | Snackbar **Undo** for 5 s |
| Open agent settings | Chat → ··· → Agent profile | Tap the agent's name in the chat header (or Settings › Agents) |
| Start a new chat | Open chat → ··· → New session | **New chat** FAB on Agents → pick an agent |
| Give an agent a skill from the web | n/a | Agent settings › Skills › **Add from a link** → install → back in Agent settings |
| Change theme or accent | n/a | Settings › General › Appearance |
| Find out why a skill won't work | n/a | An amber line in Agent settings names the missing tool, with a one-tap **Add** |

**Other flow rules:**
- Tapping the current tab returns to its root. Each settings view remembers its scroll position.
- Agent settings is a draft. A floating toolbar ("Unsaved changes · Discard · Save") appears on the first change. Back is blocked while it shows, and the snackbar explains why.
- Settings changes apply immediately and are confirmed by a snackbar.
- Destructive actions take two steps in place: the outlined **Approve** or **Remove** becomes a filled error **Confirm**.
- Sending a message while asleep wakes the node. The composer says so beforehand, and a snackbar confirms afterwards.

Skills, MCP and per-agent capability rules are unchanged from `settings-skills-mcp-spec.md`. Its §2 ASCII map now applies with sentence-case labels.

## 7. Writing

- **Name things the way the user thinks of them:**
  - "Asks", "Instructions", "Built-in tools", "Turned on";
  - not "approval gate", "persona", "tool registry", "enabled".
- **Buttons say what happens:**
  - "Approve and send", "Check and save", "Install 2", "Save server";
  - snackbars echo the verb: "Approved. Saved to the audit log."
- **Errors say what happened and how to fix it:**
  - "The server answered 401. Add a token and test again."
  - "Only HTTPS links work. Plain HTTP is blocked."
- **Empty states invite action:** "Nothing waiting. Agents ask here before they send, delete or install anything."

## 8. Accessibility

- **Contrast:** colour pairs come from the generated `on-*` roles, which meet M3 contrast in both modes. Ask text uses `on-ask-container` on `ask-container`.
- **Status never relies on colour alone:** it always comes with a word ("Needs you", "Off in Settings", "No key").
- **ARIA roles:**
  - switches have `role=switch`;
  - button groups and swatches use `radiogroup` / `radio`;
  - chips use `aria-pressed`;
  - the nav uses `aria-current`;
  - errors use `role=alert`;
  - the node state uses `role=status`.
- **Focus and keyboard:** focus rings are 3 px primary. Escape closes sheets.
- **Small screens:** the prototype goes full-bleed under 480 px wide.

## 9. Verification done

**Headless Chromium, every flow:**
- approve from Home;
- wake → working;
- decline + Undo;
- two-step delete;
- memory search empty state and pinning;
- New chat sheet;
- send while asleep;
- agent draft: blocked Back, save and discard;
- add a skill from Agent settings and return there;
- model group reorder;
- provider key;
- MCP add, both the 401 path and the success path;
- stdio server;
- OAuth sign-in;
- skill update, remove and paste-install;
- theme mode and accent switching.

There were no console errors (only a missing favicon 404 from the local server). Screenshots of light, dark and three accents were reviewed and fixed. Native Compose is not built yet.
