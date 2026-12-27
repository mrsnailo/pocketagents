# Tool Capability Evaluation — PocketAgents Runtime

Branch: `feature/tool-evaluation`
Source: `runtime/src/` (embedded Node 24 via nodejs-mobile, single esbuild ESM bundle)

## Constraints (from AGENTS.md §3)

| Constraint | Implication for tools |
|---|---|
| Single esbuild ESM bundle, no runtime `node_modules` | Cannot `require` arbitrary npm packages at runtime |
| No dynamic `require`/`eval` | No on-the-fly code loading |
| Portable to `host=node`; Android APIs in native/Kotlin only | No direct Android API access from TS modules |
| `node:sqlite` WAL mode only | Structured storage available; no arbitrary file system |
| `127.0.0.1` loopback only, per-launch token | No public inbound HTTP; outbound provider calls allowed |
| Provider keys via Android Keystore only; never plaintext in SQLite/files/config/logs | API keys for tools must go through native secure storage, not runtime config |
| Side-effecting tools need decided approval + audit | Shell/code execution must be approval-gated |
| No blocking I/O on main/UI | Tool execution must be async/streaming |

## Requested Tools: Possible vs Not Possible

| Tool | PocketAgents status | Possible in this runtime? | Why / why not | API key via Settings? |
|---|---|---|---|---|
| **Web search** | ✅ Built-in (`web_search`) | Yes | `node:fetch` + Brave/Tavily/DuckDuckGo providers. Read-only, capped 5 results / 4000 chars, 8s timeout. | Yes — Brave/Tavily keys stored in MCP secrets table (encrypted at rest) |
| **Web fetch / browse** | ❌ Not implemented | ✅ Recommended | `node:fetch` is available in Node 24. Build a bundled MCP tool `web_fetch` (GET only, read-only). Matches `web_search` pattern exactly — no new deps, no Android changes, no approval gate. Full page rendering/browser automation is not possible. | No (read-only fetch needs no key) |
| **Citations** | ⚠️ Partial | Yes | Search results return title/URL/snippet; agent can cite them manually. No auto-citation engine or source-tracking pipeline exists. | No |
| **Vector store / RAG** | ❌ Not built-in | Partially | `memory/index.ts` has NotesManager + FTS + `MockEmbeddingProvider` (deterministic bag-of-words, 16-dim) + `cosineSimilarity`. No real embedding model, no persistent vector index, no semantic search pipeline. A real RAG would need an embedding provider API key + vector index. | Yes (embedding API key) |
| **File I/O** | ⚠️ Workspace-bounded only | ✅ Recommended | Per-project `workspaceDir` (not whole `filesDir/`). Agent has full read/write/list inside the project workspace only; app-private DBs, keys, auth tokens excluded. Needs host adapter in native Kotlin + bundled MCP tools in runtime. Path-traversal guards + size caps required. | No |
| **Code execution / shell** | ❌ `shell_exec` backend=`'none'` | No (not in portable runtime) | `child_process`/`spawn` not exposed to agents. `shell_exec` is explicitly disabled (`runtime/src/tools/settings.ts:69`). Host-OS execution belongs in native code or a host adapter (PRoot/Termux/Shizuku spike S11). Not safe to enable without an isolation boundary. | No |
| **Visual understanding (image → text)** | ❌ Not implemented | Yes | OpenRouter free vision models via `node:fetch` (REST). Puter.js `img2txt` as zero-key alternative. Needs a new bundled MCP tool (`image_analysis`). Read-only, no approval gate. | Yes — OpenRouter key via MCP secrets (encrypted); Puter.js needs no key |

## Tool Settings Architecture (existing)

`runtime/src/tools/settings.ts` defines the tool settings contract:

```ts
export type ToolConfig =
  | { kind: 'web_search'; config: WebSearchConfig }
  | { kind: 'memory_search'; config: MemorySearchConfig }
  | { kind: 'shell_exec'; config: ShellExecConfig }
  | { kind: 'device_health'; config: DeviceHealthConfig }
  | { kind: 'cli_agent'; config: CliAgentConfig };
```

- `DbToolSettingsManager` persists per-tool config in `app_config` SQLite table with revision tracking (optimistic concurrency).
- `inferAvailability()` marks `shell_exec` and `cli_agent` as `'unsupported'`; `web_search`, `memory_search`, `device_health` as `'available'`.
- API keys for providers are handled separately through `McpManager` + encrypted `secrets` table (never plaintext).

## How to Add API Key Settings for New Tools

For any tool needing an API key (e.g. Brave, Tavily, an embedding provider):

1. **Add the key to MCP secrets** — `McpManager.setSecret(name, value)` encrypts at rest (AES-256-GCM) and stores in SQLite `secrets` table. Provider keys also route through `router/keys.ts` `setRuntimeProviderSecret`.
2. **Add a `WebSearchConfig`-style config** in `settings.ts` with the provider enum and optional API key fields (keys are never stored in config; only provider selection is).
3. **Read the key at execution time** from the secret store, not from config — see `runtime/src/index.ts:124-161` (web-search bundled server reads `mcpManager.getSecret('brave_api_key')`).
4. **Expose in Android Settings UI** — `SettingsModels.kt` maps provider names; masked input + validation before save; never display saved key.

## Vision tool options (image → text for text-only models)

| Option | Free tier | Capability | API key | PocketAgents fit |
|---|---|---|---|---|
| **OpenRouter free vision models** (`qwen2.5-vision:free`, `deepseek-v4-flash-vision-exp`) | Yes (rate-limited) | Real VLM vision — describes images, OCR, layout, objects, charts | Yes (free sign-up) | ⭐ Best — REST via `node:fetch`, matches `web_search` bundled pattern exactly |
| **Puter.js `img2txt`** | Unlimited, free | Image → text OCR via browser/Node SDK | No | OK — SDK-dependent, less control, mobile ToS unclear; fallback option |

**Recommended:** Build a custom `image_analysis` bundled MCP tool (same pattern as `web_search` at `runtime/src/index.ts:124`):

```ts
mcpManager.registerBundledServer('vision', [
  { name: 'image_analysis', description: 'Analyze an image and return text description', inputSchema: {...} },
], async (_tool, args) => {
  const { imageUrl, prompt } = args;
  const key = mcpManager.getSecret('openrouter_api_key');
  // fetch OpenRouter with a free vision model
  // return plain text description / OCR
});
```

- **Read-only** → no approval gate (like `web_search`)
- **Keys** → `McpManager.setSecret` → AES-256-GCM encrypted in SQLite, never plaintext
- **No extra deps** → Node 24 native `fetch` only
- **Router** → only route to vision-capable candidates (`ModelCandidate.vision: true`); if none available, return explicit `IMAGE_NOT_SUPPORTED` error

## Web fetch tool (GET a URL by address)

**Best solution:** bundled MCP tool `web_fetch` using native Node 24 `fetch`. Follows the exact `web_search` bundled-server pattern (`runtime/src/index.ts:124-161`) — zero new dependencies, no Android changes, read-only so no approval gate.

### Design

```
runtime/src/tools/web-fetch.ts      (new file)
  - WebFetchTool class
  - inputSchema: { url: string, maxChars?: number }
  - Uses node:fetch (native, Node 24)
  - GET only, timeout-capped (default 15s), size-capped (default 50KB)
  - Returns markdown/plain text (strips HTML tags minimally or returns raw)
  - Error handling: 4xx/5xx, timeout, network failure → structured error

runtime/src/index.ts:124-161        (register bundled server)
  mcpManager.registerBundledServer('web-fetch', [webFetchTool.definition], handler)
  - No API key needed for basic fetch
  - Returns { ok, url, content, error, contentType, fetchedAt }
```

### Why this fits the stack

| Constraint | How `web_fetch` satisfies it |
|---|---|
| Single esbuild bundle, no `node_modules` | Uses only `node:fetch` — zero dependencies |
| No dynamic `require`/`eval` | Static bundled MCP tool |
| Portable to `host=node` | `node:fetch` works everywhere Node 24 runs |
| `127.0.0.1` loopback only | Outbound fetch to public URLs is allowed (outbound, not inbound) |
| Provider keys via Keystore | No key needed for basic fetch |
| Side-effecting tools need approval | Read-only GET → no approval gate (like `web_search`) |
| No blocking I/O on main | Async `fetch` with `AbortController` timeout |

### Safety limits

- **Method:** GET only (no POST/PUT/DELETE — prevents accidental writes)
- **Timeout:** 15s default, configurable, `AbortController` enforced
- **Size cap:** 50KB max response body, truncated with notice
- **URL validation:** `http:`/`https:` only; reject `file:`, `ftp:`, `javascript:`, `data:`
- **SSRF guard:** block private ranges (`127.0.0.1`, `10.x`, `192.168.x`, `169.254.x`)
- **Content-type:** prefer `text/html`, `text/plain`, `text/markdown`; reject binary

### Example output

```json
{
  "ok": true,
  "url": "https://example.com/page",
  "content": "# Example Page\n\nThis is the extracted text content...",
  "contentType": "text/html",
  "fetchedAt": 1730720000000
}
```

### Integration

Register in `runtime/src/index.ts` alongside `web-search`:

```ts
mcpManager.registerBundledServer('web-fetch', [webFetchTool.definition], async (_tool, args) => {
  const tool = new WebFetchTool();
  return tool.execute(args as WebFetchArgs);
});
```

Then `ToolGateway.callTool` can route to it, and `isToolSideEffecting` returns `false` (read-only).

## Recommended Additions (feasible within constraints)

| Tool | Approach | Files to touch |
|---|---|---|
| **`web_fetch`** | New bundled MCP tool using `node:fetch` to GET a URL, return text/markdown. Read-only, timeout-capped, size-capped. | `runtime/src/tools/` new file + register in `index.ts` |
| **`image_analysis`** | New bundled MCP tool (vision). Calls OpenRouter free vision / Puter.js img2txt via `node:fetch`, returns text description. Read-only, size/timeout capped. | `runtime/src/tools/` new file + register in `index.ts` |
| **Citations** | Thin layer on top of `web_search` results; agent formats `[n]` references. No new runtime needed. | Prompting / presentation layer |
| **Semantic memory search** | Replace `MockEmbeddingProvider` with a real embedding provider (API key via settings). Store embeddings in SQLite; cosine similarity over stored vectors. | `runtime/src/memory/embeddings.ts` + settings |
| **Bounded file read/write** | Host adapter in native Kotlin exposing `read_file`/`write_file` within project workspace only. | `android/` native + `runtime/src/adapters/toolhost/` |

## Vector store / RAG evaluation

### Current state

| Component | Status | Details |
|---|---|---|
| Notes storage | ✅ | SQLite `notes` table + FTS5 (`bm25`) full-text search |
| Embedding storage | ✅ | `note_embeddings` table (note_id, dim, embedding JSON, updated_at) |
| Embedding provider | ❌ Mock only | `MockEmbeddingProvider` — 16-dim bag-of-words hash, deterministic but not production quality |
| Semantic search | ⚠️ Naive | Loads **all** embeddings from SQLite into JS, computes cosine similarity in-memory — O(n) full scan, no vector index |
| Hybrid search | ⚠️ Basic | Combines semantic (0.6 weight) + FTS (0.4 weight); both run full scans |
| Note superseding | ✅ | `supersedeNote` with audit trail |

### Efficiency verdict for PocketAgents (on-device, phone, Node 24)

| Dimension | Rating | Notes |
|---|---|---|
| **Search latency** | ⚠️ Poor at scale | O(n) JS scan of all vectors won't scale past ~hundreds of notes on a phone |
| **Memory usage** | ⚠️ High | All vectors loaded into JS heap per search |
| **Search quality** | ❌ Low | MockEmbeddingProvider is not semantic; real RAG needs a real embedding model |
| **Storage** | ✅ Fine | SQLite + JSON vectors acceptable for small note counts |
| **Implementation complexity** | ✅ Low | Already built; needs real embedding provider + bounded index |

### Recommended shape

**Hybrid search is the right shape — FTS5 for recall + lightweight semantic re-rank for precision, but bounded.**

- **FTS5 (`bm25`) as primary search** — SQLite native, indexed, fast keyword lookup against stored notes/messages
- **Semantic search as optional bounded re-rank** — only when a real embedding provider is configured via Settings (API key). Limit to recent notes (e.g., last 200) to bound latency and memory
- **No full vector database** — constraints (Node 24, single esbuild bundle, no native vector extensions, phone RAM) make a production vector store impractical
- **Hybrid search** — FTS5 for recall + lightweight semantic re-rank for precision, bounded by note count and result limit

### What efficient RAG would require

1. **Real embedding provider** — swap `MockEmbeddingProvider` for an API-backed provider (OpenRouter, etc.) via Settings API key
2. **Bounding** — cap the number of notes scanned per search (time + memory budget)
3. **Chunking** — split long documents into chunks before embedding
4. **Graceful degradation** — fall back to FTS5 if embedding provider missing or fails (already implemented)

## File I/O evaluation

### Opinionated workspace design

For a real git project on the phone, the agent should have **full read/write access only to a per-project `workspaceDir`** — not the entire `filesDir/` (which contains SQLite DBs, provider keys, auth tokens, and supervisor state that must stay private).

```
Workspace layout (opinionated):
  filesDir/
    projects/
      <projectId>/
        workspace/    ← agent has FULL access here (read/write/list)
        project.db    ← NOT accessible to agent via file tool
    global.db         ← NOT accessible
    provider-keys     ← NOT accessible
    bridge_auth.json  ← NOT accessible
```

Current code already sets `workspaceDir` per project (`runtime/src/index.ts:85-86`):

```ts
workspaceDir: process.env.WORKSPACE_ROOT ?? process.cwd(),
```

### File I/O tool contract

| Tool | Access | Approval needed? |
|---|---|---|
| `read_file` | Within `workspaceDir` only | No (read-only) |
| `write_file` | Within `workspaceDir` only | Yes (side-effecting) |
| `list_dir` | Within `workspaceDir` only | No |
| **Anything outside workspaceDir** | Blocked | N/A |

### Path guards (must enforce)

- Reject `..`, absolute paths, symlinks escaping workspace
- Resolve every path against the active project's `workspaceDir` per call — no `process.chdir()` (AGENTS.md)
- Size caps on read/write (e.g., 1MB max) for phone memory
- Write operations recorded in `audit_log` via `ToolGateway`

### Git project workflow

For a real git project on the phone:
1. User clones/opens a git repo → sets it as the project `workspaceDir`
2. Agent can `read_file`, `write_file`, `list_dir` inside that repo folder
3. Agent cannot touch `global.db`, `provider-keys`, or other app-private files
4. Git operations (`git commit`, `git push`) handled by the `cli_agent` route / host adapter, not raw file I/O

### Efficiency evaluation for PocketAgents (on-device, phone, Node 24)

| Dimension | Rating | Notes |
|---|---|---|
| **Security** | ⚠️ Critical | Arbitrary file access on a phone is dangerous — must be workspace-bounded only |
| **Performance** | ✅ Good | Local file reads/writes are fast; bounded workspace keeps it predictable |
| **Implementation** | ⚠️ Split | Native Kotlin owns FS; TS runtime needs host adapter bridge |
| **Usefulness** | ✅ High | Code editing, document processing, config management are core agent tasks |
| **Safety** | ⚠️ Needs guardrails | Path traversal, symlink escapes, writing outside workspace must be prevented |

### Recommended shape

**Bounded file read/write via host adapter — workspace-only, path-traversal protected, approval-gated for writes.**

- **Native side (`android/`):** Kotlin `File` API exposed through a host adapter (`ToolHost`/`toolhost.*` frames). Reads and writes constrained to the active project's `workspaceDir`.
- **Runtime side (`runtime/src/`):** Bundled MCP tools `read_file`, `write_file`, `list_dir` that delegate to the host adapter via `toolhost.exec`.
- **Read-only reads:** No approval needed (like `web_search`).
- **Writes:** Side-effecting → require decided approval + audit record (via `ToolGateway`).

### Not Recommended

| Approach | Reason |
|---|---|
| Arbitrary host FS access | Violates AGENTS.md §3; security risk on a personal device |
| `node:fs` in portable runtime modules | Not portable to `host=node`; Android FS belongs in native code |
| Unbounded write without approval | Side-effecting; must be approval-gated per AGENTS.md §5 |
| No size limits | Phone memory is constrained; caps needed |

## Not Recommended (unsafe / out of scope)

| Tool | Reason |
|---|---|
| Arbitrary shell / `child_process` | Violates AGENTS.md §3; no isolation boundary in portable runtime |
| Code interpreter (Python/JS execution) | No sandbox; dynamic code loading prohibited |
| Browser automation / DOM access | No browser in Node runtime; Android WebView belongs in native |
| Image generation / multi-modal | Not in portable runtime; native code owns media |
| Public inbound HTTP server | Violates loopback-only rule |

## Next Steps

If you want to proceed, the smallest coherent additions are:

1. **`web_fetch` tool** — bundled MCP tool, `node:fetch`, read-only, size/timeout caps. No API key needed.
2. **`image_analysis` tool** — bundled MCP tool for visual understanding; OpenRouter free vision models via `node:fetch`, Puter.js `img2txt` as zero-key fallback. API key via Settings (masked input → MCP secrets, encrypted).
3. **API key settings UI** — add provider key input (masked) to Settings for Brave/Tavily/OpenRouter/embedding keys, stored via `McpManager.setSecret` (encrypted).
4. **Semantic search** — swap `MockEmbeddingProvider` for a real provider keyed by settings; store embeddings in SQLite.
5. **Bounded file read/write** — host adapter + `read_file`/`write_file`/`list_dir` bundled MCP tools scoped to per-project `workspaceDir`, path-traversal guarded, write approval-gated.

Branch `feature/tool-evaluation` is created from `main` and ready for implementation.