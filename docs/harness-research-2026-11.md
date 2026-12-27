# Harness research before R2

Date: 2026-11-13. Purpose: check the R2 (Harness) plan in `roadmap-2026-11.md` against how small,
strong agent harnesses are built, before any R2 code is written.

## 1. What was read

Source code and prompt files, at the HEAD of each repository on 2026-11-11 to 11-13:

| Group | Projects |
|---|---|
| Minimal | pi (`earendil-works/pi`), mini-swe-agent, smolagents |
| Production | opencode, Codex CLI, Goose |
| Browser | Playwright MCP, browser-use (1.0.3 and the last 0.x tag), agent-browser |
| Personal agent | OpenClaw, Hermes Agent, nanobot |

Published guidance: Anthropic's engineering posts and API docs (tools, context engineering, skills,
context editing, prompt caching, advanced tool use), OpenAI's prompting, compaction and caching guides,
and write-ups by Manus, Zechner (pi), Cognition, Chroma, Willison, Ball and HumanLayer.

Limits of this research:

- Four research agents did the reading. Two of them re-checked a sample of the quoted constants
  (about 10 and about 30); the rest is as their sub-readers reported it.
- OpenAI's "Unrolling the Codex agent loop" could not be opened (403); nothing here depends on it.
- No project publishes tokens per browser step. Benchmark claims in READMEs were not checked.
- Evidence for small and free models specifically is thin. Tool-count advice below comes from
  strong-model sources and from what the projects ship, not from a measured threshold.

## 2. What the projects agree on

1. **The loop is small; the work is in the tools and the context.** Every loop ends when the model
   stops calling tools. System prompts run from one sentence (mini-swe-agent) to about 5k tokens
   (Codex); pi, opencode and Goose sit at 200 to 500 tokens.
2. **The request prefix is append-only.** Environment details are kept out of the system prompt and
   appended as a message only when they change (pi, Codex, opencode, Goose). Goose tests that request
   N is a byte prefix of request N+1.
3. **Bad tool calls are tool results, never exceptions.** The error names what was wrong, echoes what
   was received and says to call again. Unknown tool names get the list of available tools.
   opencode and Goose also repair arguments before validation (stringified objects, numbers and
   booleans sent as strings, mangled tool names).
4. **Large tool output is capped per result and spilled to a file.** The truncation notice gives
   totals and the exact way to read the rest. Head or tail is chosen per tool (tail for command
   output, head for documents).
5. **Skills are a name-and-description listing, loaded on demand.** Listings are budgeted (Codex: 2% of
   the window; OpenClaw: 150 skills or 18,000 characters).
6. **Compaction keeps a recent tail verbatim and a structured summary.** The trigger is a reserve
   (window minus max(15%, 16k) in opencode), not a flat percentage. Later compactions update the
   previous summary. An overflow error from the provider triggers one compact-and-retry.
7. **The loop emits events to a sink; the UI is one subscriber.** opencode writes events to SQLite
   first, lets clients replay by sequence number and resumes orphaned turns at start-up.
8. **Deferred tools appear on the next call and stay loaded.** pi, Codex and Goose all do this, with
   BM25 search and about 8 results. Only MCP and plugin tools are deferred; built-ins stay loaded.
9. **Tests use a scripted fake provider** (pi, mini-swe-agent, opencode, Codex), with live model evals
   kept separate and repeated.

## 3. Where they disagree with the R2 plan

| R2 item | Finding | Change |
|---|---|---|
| Clear old tool results before compaction | opencode removed it; Goose ships it off; pi, Codex and mini-swe-agent never had it. Each clear rewrites the prefix. Hermes prunes only as the first step of compaction. | No continuous clearing. Cap each result when it is produced, and prune old results only inside a compaction, which rewrites the prefix anyway. |
| Environment block in a trailing message | Re-attaching it every turn moves the cache boundary. | Append once, and again only when a value changes. Date, not time. |
| Auto-recall of top notes every turn | Hermes injects a fixed block of about 2,200 characters; OpenClaw makes recall optional. Chroma's results show irrelevant context lowers accuracy. | One small frozen block per session (titles and one-liners) plus the existing memory search tool. |
| 12 or fewer loaded tools, `tool_search` for the rest | pi loads 4; Anthropic advises 3 to 5 loaded and search above 10 tools. Hermes defers only MCP tools. | Profiles of about 8 built-ins, always loaded. `tool_search` covers MCP tools only; results appear on the next call and stay loaded. |
| Diff-only browser action results | Playwright has no diff mode. agent-browser falls back to a full snapshot when the delta reaches 70% of the tree. | One-line verdict (`no change`, `page changed`, `navigated to <url>`), a mark on new elements, and a bounded delta with full-snapshot fallback. |
| Cache breakpoints | Explicit breakpoints only exist on native Anthropic and OpenRouter-to-Anthropic. Anthropic's OpenAI-compatible endpoint does not cache. Groq caches three models. NVIDIA, Kilo and OpenCode Zen are undocumented. | A byte-stable prefix first, proven by a prefix test; log `cached_tokens` per call; breakpoints for the two Anthropic routes only. |
| Wrap tool output as untrusted | Six coding harnesses do not wrap. OpenClaw and agent-browser do, with a nonce. All rely on approvals as the real control. | Keep the wrapper for browser, web and MCP output, with a nonce. Treat it as a label, not a defence. |
| `skill_read` tool | pi, Codex and OpenClaw load skills with the plain read tool; opencode, Goose and Hermes have a dedicated tool. | Keep `skill_read`: the phone has no general file-read tool in every profile. Add a way for the user to force a skill. |

Supported as planned: the `<skills>` listing, `browser_find`, scoped snapshots, the `TurnEngine`
extraction, the trace table and the replay suite.

## 4. What the plan was missing

Loop:

- A response cut off at the output limit (`finish_reason=length`): do not run its tool calls; tell
  the model to re-issue them. Fail the turn after three in a row.
- Three consecutive malformed tool calls end the turn with a clear error.
- Three identical consecutive calls trigger a nudge (Hermes); a hard stop needs more evidence, since
  opencode, Codex and Goose ship no loop detection.
- A step budget per turn, a warning to the model near the end, and a forced final answer at the limit.
- Empty-response retries, and retry delays that honour `retry-after`.
- Synthetic results for tool calls left open by a cancel.

Context:

- Token counts from provider usage plus an estimate for the newest messages.
- A todo list that is re-injected after compaction.
- Repair of orphaned tool-call pairs after compaction.
- Caps on MCP tool descriptions (Codex: 1,000 bytes) and on the tokens one server may add.

Browser:

- Tab, dialog and scroll position in every action result; an automatic-switch notice for new tabs.
- References only for elements that can be hit, and "covered by X" when a tap is blocked.
- A depth limit on snapshots.

Testing:

- A scripted fake provider for loop tests in CI.
- Three to five trials per live task; single runs cannot separate small differences.
- A prefix-invariance assertion in the replay suite.

Later phases:

- Scheduled turns that can finish silently, with a restricted tool set and no model call when nothing
  is due (R4).
- A policy for messages sent while a turn runs: steer, queue or interrupt (R5).

## 5. Open decisions

1. **Argument repair before validation.** opencode and Goose ship it and it is the cheapest gain for
   weak models. It also sits close to the project's no-workarounds rule. Recommended: allow lossless
   repairs only (a JSON string where an object is expected, `"3"` for a number, a known prefix on a
   tool name) and log every repair in the trace.
2. **Approval for actions that can leak data once untrusted content is in context** (navigation with
   data in the URL, `git push`, MCP sends). This is the control the literature points to, but it adds
   prompts. Recommended: decide after the trace table shows how often it would fire.
3. **Text-parsed tool calls for models without native tool calling** (Goose, mini-swe-agent).
   Recommended: skip; pick models that support tools.
