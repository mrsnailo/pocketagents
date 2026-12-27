# Tool Host Adapter Requirements — Browser, Git, File I/O

Branch: `feature/tool-evaluation`
Source: gaps identified against portable Node.js runtime constraints (AGENTS.md §3)

## Problem

PocketAgents agents need to perform real-world tasks that the portable Node.js runtime cannot do directly:

| Capability | Portable Node runtime can do it? | Why not |
|---|---|---|
| **Git** (clone, commit, push, pull, status, diff) | ❌ No | No `child_process` in portable TS. No runtime `node_modules` to `require('simple-git')`. |
| **Read files** | ❌ No agent-facing tool | `node:fs` used internally only. Agents have no `read_file` MCP tool. |
| **Create / edit files** | ❌ No agent-facing tool | Same as read. Writes are side-effecting; need approval + audit. |
| **Browser automation** (log in, click, type, navigate) | ❌ No | No browser engine in Node.js. No DOM. No Playwright/Puppeteer possible in portable TS. |

AGENTS.md §3 is explicit: *"Android APIs belong in native code or host adapters, never inside portable runtime modules"* and *"No runtime node_modules discovery or dynamic require/eval."*

## Required solution

Add **native Android host adapters** exposed through the `ToolHost` / `toolhost.*` WebSocket bridge contract. The portable TS runtime asks; native Kotlin executes.

```
┌─────────────────────────────────────┐
│  Agent (TS, portable runtime)       │  browse("login to X"), git("commit"), write_file(...)
└──────────┬──────────────────────────┘
           │ toolhost.* frames (WebSocket)
┌──────────▼──────────────────────────┐
│  Bridge (runtime/src/bridge/)       │  routes toolhost.exec → host adapter
└──────────┬──────────────────────────┘
           │ JNI / native method calls
┌──────────▼──────────────────────────┐
│  Native Kotlin host adapters        │
│  - WebView / Chrome automation      │  browser_navigate, click, type, screenshot
│  - ProcessBuilder (git binary)      │  git clone, commit, push, pull, status, diff
│  - java.io.File (workspace only)    │  read_file, write_file, list_dir
└─────────────────────────────────────┘
```

## Per-capability contract

| Capability | Native side (Kotlin) | Runtime side (TS) | Approval? |
|---|---|---|---|
| **Git** | `ProcessBuilder` running system `git`, cwd bounded to project `workspaceDir`, allowlist of subcommands (`clone`, `add`, `commit`, `push`, `pull`, `status`, `diff`, `log`) | Bundled MCP tool `git` → `toolhost.exec` | Yes for writes (`commit`, `push`, `add`); No for reads (`status`, `diff`, `log`) |
| **Read files** | `java.io.File` read within project `workspaceDir` only, path-traversal guarded | Bundled MCP tool `read_file` → `toolhost.exec` | No |
| **Write files** | `java.io.File` write within project `workspaceDir` only | Bundled MCP tool `write_file` → `toolhost.exec` | Yes (side-effecting) |
| **List dir** | `java.io.File.listFiles()` within `workspaceDir` | Bundled MCP tool `list_dir` → `toolhost.exec` | No |
| **Browser nav** | Android `WebView` (or Chrome Custom Tabs), JS injection to read DOM | Bundled MCP tool `browser_navigate` → `toolhost.exec` | No (read-only navigation) |
| **Browser click/type** | WebView JS injection + accessibility, form submission | Bundled MCP tool `browser_click`, `browser_type`, `browser_submit` | Yes (state-changing) |
| **Browser screenshot** | WebView capture to bitmap → base64 or temp file | Bundled MCP tool `browser_screenshot` → `toolhost.exec` | No |

## Workspace layout (opinionated)

```
filesDir/
  projects/
    <projectId>/
      workspace/    ← agent has FULL access here (read/write/list)
      project.db    ← NOT accessible to agent via file tool
  global.db         ← NOT accessible
  provider-keys     ← NOT accessible
  bridge_auth.json  ← NOT accessible
```

The agent must **never** access anything outside the active project's `workspaceDir`. Path resolution happens per call against `workspaceDir` (no `process.chdir()` — AGENTS.md).

## Security constraints (AGENTS.md §5)

| Rule | Application |
|---|---|
| No credentials in plaintext | Website session cookies handled by native WebView cookie store. Never written to SQLite, files, config, or logs. |
| No saving website passwords | Prefer ephemeral session cookies over storing credentials in `McpManager.setSecret`. |
| Approval for side effects | Git push/commit, file write, form submit, click "buy"/"delete" require decided approval + audit record via `ToolGateway.callTool`. |
| Sandboxed cwd | Git and file ops resolve against active project `workspaceDir` per call. |
| Output caps | Browser HTML/DOM dumps and git diffs bounded in size (e.g., 1MB) to protect phone memory. |
| Allowlist only | Git subcommands, file paths, browser actions — all allowlisted. No arbitrary `sh -c`. |

## What exists already (partial)

- `runtime/src/bridge/index.ts` handles `toolhost.exec` frames (lines 1166, 1213) — bridge wiring is present.
- `runtime/src/cli-agent/index.ts` has a hardened execution pattern to follow: no shell (`spawn` not `exec`), shell-meta rejection, forbidden env keys, hard timeout, output byte caps.
- `runtime/src/tools/settings.ts` defines the `ToolConfig` type and `DbToolSettingsManager` — can add `file_io`, `browser`, `git` tool kinds.
- `runtime/src/tools/gateway.ts` enforces enablement, approval, cost ceiling, daily cap, and audit logging — reusable for new tools.

## What is missing

1. **`runtime/src/adapters/toolhost/index.ts`** — the `ToolHost` port (interface + types) is imported but does not exist.
2. **Native Kotlin host adapter** — no Android implementation of `ProcessBuilder` (git), `java.io.File` (files), or `WebView` (browser) behind the ToolHost port.
3. **Bundled MCP tools** — `read_file`, `write_file`, `list_dir`, `git`, `browser_navigate`, `browser_click`, `browser_type`, `browser_screenshot` do not exist.
4. **Settings entries** — no `file_io`, `browser`, `git` tool configs in `settings.ts` DEFAULTS or `inferAvailability`.
5. **Approval integration** — new side-effecting tools must route through `ToolGateway.callTool` with `approvalId`.

## Recommended implementation order

1. **Define the ToolHost port** — `runtime/src/adapters/toolhost/index.ts` with `ToolHost`, `ToolHostExecOpts`, `ToolHostStream`, `ToolHostExitInfo` types.
2. **Implement native Kotlin adapter** — file I/O first (`java.io.File` bounded to `workspaceDir`), then git (`ProcessBuilder`), then browser (`WebView`).
3. **Wire the bridge** — connect `toolhost.exec` frames in `runtime/src/bridge/index.ts` to the native adapter.
4. **Add bundled MCP tools** — `read_file`, `write_file`, `list_dir` (read-only, no approval), then `git` and `browser_*` (side-effecting, approval-gated).
5. **Add settings toggles** — enable/disable per tool in `settings.ts`, exposed in Android Settings UI.
6. **Security review** — credential handling, path traversal, output caps, approval gating.

## Effort

This is a **major feature**, not a small change. It spans native Android code, the ToolHost bridge contract (currently missing implementation), approval/audit infrastructure, and a security review for credential handling. There is no shortcut through the portable Node runtime.
