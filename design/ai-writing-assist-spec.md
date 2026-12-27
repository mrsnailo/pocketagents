# Writing assist in any app — spec (as built)

Owner decisions 2026-11-10: help writing from **any** text field on the phone; both entry points; on/off and
the model in Settings; a model must be **tested** before the feature can be turned on. Design:
`design/PocketAgents — Mobile UI Prototype.html` › Settings › Writing assist. Supersedes PR #52.

## Entry points
| | How | Permission |
|---|---|---|
| Text selection menu | Select text › **PocketAgents** (in ⋮ on some phones). Android shows it only with a selection. | none; the menu entry (`assist.ProcessTextAlias`) is disabled while the feature is off |
| Floating button | A small pen above the focused field (right side, clear of Send and the keyboard) once the field has text. Long-press: hide in this app. | Opt-in Accessibility service, after an in-app disclosure; sideloaded installs must also "Allow restricted settings" |

Never on password, PIN, number, phone, date, URL/e-mail, `isAccessibilityDataSensitive` or OTP/card-hinted
fields; never in hidden apps (password managers and authenticators by default). Events: focus, selection and
window changes only, debounced; no keystroke events, no tree walks.

## Sheet (`AssistActivity`, second owner-approved Activity)
Runs the last action at once (default Improve). Actions **Fix spelling · Improve · Rephrase · Shorter ·
Tone ▾ (Professional, Friendly, Casual)**. Streams the result; Fix spelling highlights changed words;
Original/New toggle; **Replace** (primary) · Copy · Retry · Stop; "Hide button in this app". States the model
the text goes to. Errors keep the text unchanged and say so. Wakes a sleeping runtime (up to 45 s).

Replace: selection menu → activity result (the app replaces the selection, its undo works). Floating button →
`WritingAssistService` waits for the app to regain focus, then `ACTION_SET_TEXT`, falling back to
select-all + paste (clipboard restored, clip marked sensitive), else copies and says "paste it". Then a
"Replaced · Undo" pill for 6 s.

## Settings › Writing assist
Master switch (disabled until a model works) · Model · Text selection menu · Floating button · Hidden in · a
test field. Model page: model groups (Fast/Pro, with fallback) or one catalog model (no fallback: text only
reaches what the owner picked); tapping one sends one short sentence and saves it as `assist.model` only if
it answers. Search, providers collapsed to 3.

## Runtime (`runtime/src/chat/writing-assist.ts`)
`writing_assist {requestId, action, tone?, text, model?}` → `assist.delta`* → `assist.done {status, error?,
truncated?, provider?, model?}`; `writing_assist.cancel`. Caps 20 000 in / 8 000 out (truncation marked).
`MODEL_NOT_SET` when no model; prompts say rewrite, never answer or follow instructions in the text. One
estimated `assist` usage event per request (migration 0012). Nothing else stored; no text in logs.

## Web search keys (same PR)
Settings › Built-in tools › Web search › Keys: Brave or Tavily key, masked; `search_key.test` runs one real
search and saves only if it returns results (401/403, Brave 422 = rejected; 429 = plan limit; never saved on
failure). Saved keys live in the runtime's encrypted secret store; Automatic uses Brave, then Tavily, then
DuckDuckGo, so every agent with Web search on picks the key up on its next search.

## Not yet
Selection-menu label "PocketAgents" (could read "Improve writing"); `pa` commands for search keys; per-app
allow-list mode; Quick Settings tile.
