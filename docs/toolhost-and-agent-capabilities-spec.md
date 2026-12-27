# PocketAgents — ToolHost Adapter & Agent Capabilities Implementation Spec

**Document Version:** 1.0.0  
**Target Architecture:** Brain-and-Hands (Embedded Node 24 Brain + Termux ToolHost Hands)  
**Parent Document:** `architecture-recommendation.md`  
**Prerequisite:** PR #21 (M0 Protocol Foundation) merged to `main`  
**Applicable Standards:** `AGENTS.md` (§3 Stack Boundaries, §4 UI Contract, §5 Safety & Data Custody, §7 Validation)

---

## 1. Overview & File Map

This specification provides the deterministic, step-by-step implementation blueprint for adding in-process Git capabilities, secure ToolHost external command execution (Termux), and AI agent skills (`agent-reach`) to PocketAgents.

### 1.1 Complete File Ledger

| Action | File Path | Purpose |
|---|---|---|
| **Modify** | `runtime/package.json` | Add `isomorphic-git` dependency |
| **Create** | `runtime/src/tools/git/types.ts` | Type definitions for Git operations & parameters |
| **Create** | `runtime/src/tools/git/index.ts` | In-process `isomorphic-git` wrapper bound to `node:fs` |
| **Create** | `runtime/src/adapters/toolhost/contract.ts` | Universal `ToolHostAdapter` interfaces and options |
| **Create** | `runtime/src/adapters/toolhost/security.ts` | Allowlist, path containment, env scrubbing, spill-to-disk |
| **Create** | `runtime/src/adapters/toolhost/loopback-client.ts` | HTTP loopback transport to Termux daemon (`127.0.0.1:49152`) |
| **Create** | `runtime/src/adapters/toolhost/intent-client.ts` | Fallback Android Intent transport via Bridge WebSocket |
| **Create** | `runtime/src/adapters/toolhost/index.ts` | Composite ToolHost adapter with auto-detection |
| **Create** | `runtime/src/skills/reach.ts` | `agent-reach` skill discovery, schema generation, execution |
| **Modify** | `runtime/src/tools/gateway.ts` | Register Git and ToolHost tools with strict classifications |
| **Modify** | `runtime/src/index.ts` | Initialize Git tool, ToolHost adapter, and skill discovery |
| **Create** | `runtime/test/unit/tools-git.test.ts` | Unit tests for in-process Git operations |
| **Create** | `runtime/test/unit/toolhost-security.test.ts` | Unit tests for allowlist, traversal, and spill-to-disk |
| **Create** | `runtime/test/unit/toolhost-adapter.test.ts` | Unit tests for loopback and intent transports |
| **Create** | `runtime/test/unit/reach-skill.test.ts` | Unit tests for `agent-reach` probe parsing and execution |

---

## 2. In-Process Git (`isomorphic-git`)

### 2.1 Dependency Update (`runtime/package.json`)
Add `isomorphic-git` to dependencies:
```json
{
  "dependencies": {
    "isomorphic-git": "^1.27.0",
    "ws": "^8.18.0"
  }
}
```

### 2.2 Interface Types (`runtime/src/tools/git/types.ts`)
```typescript
export interface GitStatusEntry {
  filepath: string;
  staged: boolean;
  modified: boolean;
  untracked: boolean;
  deleted: boolean;
}

export interface GitStatusResult {
  entries: GitStatusEntry[];
  clean: boolean;
}

export interface GitCommitOptions {
  message: string;
  authorName?: string;
  authorEmail?: string;
  subpath?: string;
}

export interface GitLogEntry {
  oid: string;
  message: string;
  author: {
    name: string;
    email: string;
    timestamp: number;
  };
}

export interface GitDiffOptions {
  subpath?: string;
  staged?: boolean;
}
```

### 2.3 Implementation (`runtime/src/tools/git/index.ts`)
```typescript
import git from 'isomorphic-git';
import fs from 'node:fs';
import path from 'node:path';
import {
  GitStatusResult,
  GitStatusEntry,
  GitCommitOptions,
  GitLogEntry,
  GitDiffOptions,
} from './types.js';

export interface GitToolConfig {
  workspaceDir: string;
}

export class GitTool {
  constructor(private readonly config: GitToolConfig) {}

  private resolveDir(subpath = ''): string {
    const resolved = path.resolve(this.config.workspaceDir, subpath);
    const rel = path.relative(this.config.workspaceDir, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`PATH_TRAVERSAL_DENIED: subpath '${subpath}' resolves outside workspace`);
    }
    return resolved;
  }

  async status(subpath = ''): Promise<GitStatusResult> {
    const dir = this.resolveDir(subpath);
    const matrix = await git.statusMatrix({ fs, dir });

    const entries: GitStatusEntry[] = matrix.map(([filepath, head, workdir, stage]) => {
      return {
        filepath,
        staged: stage > 1,
        modified: head === 1 && workdir === 2,
        untracked: head === 0 && workdir === 2,
        deleted: head === 1 && workdir === 0,
      };
    }).filter(e => e.modified || e.untracked || e.deleted || e.staged);

    return {
      entries,
      clean: entries.length === 0,
    };
  }

  async log(depth = 10, subpath = ''): Promise<GitLogEntry[]> {
    const dir = this.resolveDir(subpath);
    const commits = await git.log({ fs, dir, depth });
    return commits.map(c => ({
      oid: c.oid,
      message: c.commit.message.trim(),
      author: {
        name: c.commit.author.name,
        email: c.commit.author.email,
        timestamp: c.commit.author.timestamp,
      },
    }));
  }

  async commit(opts: GitCommitOptions): Promise<{ oid: string }> {
    const dir = this.resolveDir(opts.subpath ?? '');
    const oid = await git.commit({
      fs,
      dir,
      message: opts.message,
      author: {
        name: opts.authorName || 'PocketAgent',
        email: opts.authorEmail || 'agent@pocketagents.local',
      },
    });
    return { oid };
  }

  async add(filepath: string, subpath = ''): Promise<{ ok: boolean }> {
    const dir = this.resolveDir(subpath);
    await git.add({ fs, dir, filepath });
    return { ok: true };
  }
}
```

### 2.4 ToolGateway Classifications
Register in `runtime/src/tools/gateway.ts`:
- `git_status`: `sideEffecting: false`, `mutatesProject: false` (Zero approval required)
- `git_log`: `sideEffecting: false`, `mutatesProject: false` (Zero approval required)
- `git_add`: `sideEffecting: true`, `mutatesProject: true` (Pre-authorized or auto-approved within active workspace)
- `git_commit`: `sideEffecting: true`, `mutatesProject: true` (Gated by `ApprovalManager`)

---

## 3. ToolHost Security Sandbox (`security.ts`)

Any code executing shell commands or invoking external binaries MUST pass through `runtime/src/adapters/toolhost/security.ts`.

### 3.1 Strict Security Module (`runtime/src/adapters/toolhost/security.ts`)
```typescript
import path from 'node:path';
import fs from 'node:fs/promises';

export const ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'python3',
  'python',
  'pip',
  'agent-reach',
  'curl',
  'jq',
  'git',
  'node',
]);

const FORBIDDEN_SHELL_META = /[;&|><`$()]/;

const FORBIDDEN_ENV_PREFIXES = [
  'OPENAI_',
  'ANTHROPIC_',
  'GEMINI_',
  'DEEPSEEK_',
  'GROQ_',
  'MISTRAL_',
  'BRIDGE_',
  'TOKEN',
  'SECRET',
  'KEY',
  'AUTH',
];

export const MAX_IN_MEMORY_OUTPUT_BYTES = 64 * 1024; // 64 KB per PRD §F26

export function assertAllowedCommand(command: string): void {
  const binaryName = path.basename(command.trim());
  if (!ALLOWED_COMMANDS.has(binaryName)) {
    throw new Error(`SECURITY_REJECTED: command '${binaryName}' is not in the ToolHost allowlist`);
  }
}

export function assertNoShellMeta(args: string[]): void {
  for (const arg of args) {
    if (FORBIDDEN_SHELL_META.test(arg)) {
      throw new Error(`SECURITY_REJECTED: argument '${arg}' contains prohibited shell control characters`);
    }
  }
}

export function assertContainedWorkspace(targetDir: string, workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir, targetDir);
  const rel = path.relative(workspaceDir, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`SECURITY_REJECTED: directory '${targetDir}' escapes workspace boundary '${workspaceDir}'`);
  }
  return resolved;
}

export function sanitizeEnvironment(userEnv?: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {
    PATH: '/data/data/com.termux/files/usr/bin:/bin:/usr/bin',
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    HOME: '/data/data/com.termux/files/home',
  };

  if (!userEnv) return sanitized;

  for (const [k, v] of Object.entries(userEnv)) {
    const upper = k.toUpperCase();
    const isForbidden = FORBIDDEN_ENV_PREFIXES.some(prefix => upper.includes(prefix));
    if (!isForbidden) {
      sanitized[k] = v;
    }
  }
  return sanitized;
}

export async function handleSpillToDisk(
  stdout: string,
  stderr: string,
  spillDirectory: string,
  runId: string
): Promise<{ stdout: string; stderr: string; spillPath?: string }> {
  const totalBytes = Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(stderr, 'utf8');
  if (totalBytes <= MAX_IN_MEMORY_OUTPUT_BYTES) {
    return { stdout, stderr };
  }

  await fs.mkdir(spillDirectory, { recursive: true });
  const filename = `toolhost-${runId}-${Date.now()}.log`;
  const spillPath = path.join(spillDirectory, filename);

  const fullLog = `=== STDOUT ===\n${stdout}\n\n=== STDERR ===\n${stderr}\n`;
  await fs.writeFile(spillPath, fullLog, 'utf8');

  // Truncate in-memory output to avoid V8 heap spikes
  const truncatedStdout = stdout.slice(0, MAX_IN_MEMORY_OUTPUT_BYTES / 2) + '\n... [TRUNCATED - Full log spilled to disk]';
  const truncatedStderr = stderr.slice(0, MAX_IN_MEMORY_OUTPUT_BYTES / 2);

  return {
    stdout: truncatedStdout,
    stderr: truncatedStderr,
    spillPath,
  };
}
```

---

## 4. ToolHost Adapter Contract & Transports

### 4.1 Adapter Interface (`runtime/src/adapters/toolhost/contract.ts`)
```typescript
export interface ToolHostExecutionOptions {
  command: string;
  args: string[];
  cwd: string;
  workspaceDir: string;
  spillDir: string;
  runId: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ToolHostExecutionResult {
  status: 'ok' | 'error' | 'timeout' | 'cancelled';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  spillPath?: string;
  durationMs: number;
}

export interface ToolHostAdapter {
  readonly id: string;
  isAvailable(): Promise<boolean>;
  execute(opts: ToolHostExecutionOptions): Promise<ToolHostExecutionResult>;
}
```

### 4.2 Loopback Daemon Transport (`runtime/src/adapters/toolhost/loopback-client.ts`)
```typescript
import { ToolHostAdapter, ToolHostExecutionOptions, ToolHostExecutionResult } from './contract.js';
import {
  assertAllowedCommand,
  assertNoShellMeta,
  assertContainedWorkspace,
  sanitizeEnvironment,
  handleSpillToDisk,
} from './security.js';

export interface LoopbackClientConfig {
  endpoint?: string; // Default: 'http://127.0.0.1:49152'
  token: string;     // 32-byte hex token
}

export class LoopbackToolHostAdapter implements ToolHostAdapter {
  readonly id = 'termux-loopback';
  private readonly endpoint: string;

  constructor(private readonly config: LoopbackClientConfig) {
    this.endpoint = config.endpoint || 'http://127.0.0.1:49152';
  }

  async isAvailable(): Promise<boolean> {
    try {
      const res = await fetch(`${this.endpoint}/health`, {
        headers: { 'X-ToolHost-Token': this.config.token },
        signal: AbortSignal.timeout(1000),
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  async execute(opts: ToolHostExecutionOptions): Promise<ToolHostExecutionResult> {
    const startTime = Date.now();
    assertAllowedCommand(opts.command);
    assertNoShellMeta(opts.args);
    const resolvedCwd = assertContainedWorkspace(opts.cwd, opts.workspaceDir);
    const sanitizedEnv = sanitizeEnvironment(opts.env);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30000);

    if (opts.signal) {
      opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    try {
      const res = await fetch(`${this.endpoint}/execute`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ToolHost-Token': this.config.token,
        },
        body: JSON.stringify({
          command: opts.command,
          args: opts.args,
          cwd: resolvedCwd,
          env: sanitizedEnv,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!res.ok) {
        const errText = await res.text();
        return {
          status: 'error',
          exitCode: res.status,
          stdout: '',
          stderr: `DAEMON_ERROR (${res.status}): ${errText}`,
          durationMs: Date.now() - startTime,
        };
      }

      const raw = await res.json() as { exitCode: number; stdout: string; stderr: string };
      const processed = await handleSpillToDisk(raw.stdout, raw.stderr, opts.spillDir, opts.runId);

      return {
        status: raw.exitCode === 0 ? 'ok' : 'error',
        exitCode: raw.exitCode,
        stdout: processed.stdout,
        stderr: processed.stderr,
        spillPath: processed.spillPath,
        durationMs: Date.now() - startTime,
      };
    } catch (err: any) {
      clearTimeout(timeout);
      if (err.name === 'AbortError') {
        const wasCancelled = opts.signal?.aborted;
        return {
          status: wasCancelled ? 'cancelled' : 'timeout',
          exitCode: null,
          stdout: '',
          stderr: wasCancelled ? 'OPERATION_CANCELLED' : 'EXECUTION_TIMEOUT',
          durationMs: Date.now() - startTime,
        };
      }
      return {
        status: 'error',
        exitCode: null,
        stdout: '',
        stderr: `TRANSPORT_FAILED: ${err.message}`,
        durationMs: Date.now() - startTime,
      };
    }
  }
}
```

---

## 5. Dynamic Skill Integration (`agent-reach`)

### 5.1 Discovery & Schemas (`runtime/src/skills/reach.ts`)
```typescript
import { ToolHostAdapter } from '../adapters/toolhost/contract.js';

export interface ReachDoctorPlatform {
  platform: string;
  backend: string;
  available: boolean;
}

export interface ReachDoctorOutput {
  status: string;
  platforms: ReachDoctorPlatform[];
}

export class AgentReachSkill {
  private availablePlatforms: Set<string> = new Set();
  private initialized = false;

  constructor(
    private readonly toolHost: ToolHostAdapter,
    private readonly workspaceDir: string,
    private readonly spillDir: string
  ) {}

  async probe(): Promise<boolean> {
    if (!(await this.toolHost.isAvailable())) {
      this.initialized = false;
      return false;
    }

    const result = await this.toolHost.execute({
      command: 'agent-reach',
      args: ['doctor', '--json'],
      cwd: '.',
      workspaceDir: this.workspaceDir,
      spillDir: this.spillDir,
      runId: 'reach-probe',
      timeoutMs: 5000,
    });

    if (result.status !== 'ok') {
      this.initialized = false;
      return false;
    }

    try {
      const data = JSON.parse(result.stdout) as ReachDoctorOutput;
      this.availablePlatforms.clear();
      for (const p of data.platforms) {
        if (p.available) {
          this.availablePlatforms.add(p.platform);
        }
      }
      this.initialized = true;
      return true;
    } catch {
      this.initialized = false;
      return false;
    }
  }

  isPlatformSupported(platform: string): boolean {
    return this.availablePlatforms.has(platform.toLowerCase());
  }

  async search(platform: string, query: string): Promise<string> {
    if (!this.initialized) {
      throw new Error('AGENT_REACH_UNAVAILABLE: probe failed or not initialized');
    }

    const res = await this.toolHost.execute({
      command: 'agent-reach',
      args: ['search', '--platform', platform, '--query', query],
      cwd: '.',
      workspaceDir: this.workspaceDir,
      spillDir: this.spillDir,
      runId: `reach-search-${Date.now()}`,
      timeoutMs: 30000,
    });

    if (res.status !== 'ok') {
      throw new Error(`REACH_SEARCH_FAILED: ${res.stderr || res.stdout}`);
    }
    return res.stdout;
  }
}
```

---

## 6. Verification and Unit Testing Plan

### 6.1 Test Suite Structure
1. `runtime/test/unit/tools-git.test.ts`:
   - `status`: asserts modified, untracked, deleted arrays match expected git changes.
   - `path-traversal`: verifies `subpath: '../../etc'` throws `PATH_TRAVERSAL_DENIED`.
   - `commit`: creates commit on mock fs and asserts valid 40-character SHA returned.
2. `runtime/test/unit/toolhost-security.test.ts`:
   - `assertAllowedCommand`: allows `python3`, `agent-reach`, rejects `bash`, `rm`, `sh`.
   - `assertNoShellMeta`: rejects `;`, `|`, `&&`, `$()`.
   - `assertContainedWorkspace`: rejects relative traversal outside workspace root.
   - `sanitizeEnvironment`: scrubs `OPENAI_API_KEY`, `BRIDGE_TOKEN`, preserves `PATH`.
   - `handleSpillToDisk`: truncates 100 KB payload, creates spill file, leaves heap under 64 KB.
3. `runtime/test/unit/toolhost-adapter.test.ts`:
   - Mock HTTP server tests: successful execution, non-zero exit codes, timeout cancellation.
4. `runtime/test/unit/reach-skill.test.ts`:
   - Parses valid and invalid `agent-reach doctor --json` mocks.
   - Dispatches validated searches and rejects unprobed platforms.

---

## 7. Step-by-Step Execution Sequence for Any Coding Agent

Follow these exact steps in order:

1. **Checkout & Prerequisite Verification:**
   Ensure PR #21 is merged to `main`, or work directly on branch `feature/toolhost-adapter` branched from PR #21 HEAD.
2. **Install `isomorphic-git`:**
   Run `cd runtime && npm install isomorphic-git`.
3. **Implement Files in Order:**
   - Step 3.1: Create `runtime/src/tools/git/types.ts`
   - Step 3.2: Create `runtime/src/tools/git/index.ts`
   - Step 3.3: Create `runtime/test/unit/tools-git.test.ts`
   - Run `npm test -- tools-git.test.ts` and verify green.
   - Step 3.4: Create `runtime/src/adapters/toolhost/contract.ts`
   - Step 3.5: Create `runtime/src/adapters/toolhost/security.ts`
   - Step 3.6: Create `runtime/test/unit/toolhost-security.test.ts`
   - Run `npm test -- toolhost-security.test.ts` and verify green.
   - Step 3.7: Create `runtime/src/adapters/toolhost/loopback-client.ts`
   - Step 3.8: Create `runtime/src/adapters/toolhost/index.ts`
   - Step 3.9: Create `runtime/src/skills/reach.ts`
   - Step 3.10: Create `runtime/test/unit/reach-skill.test.ts`
   - Run `npm test` and verify all tests pass.
4. **Register in ToolGateway & Bootstrap:**
   - Add tool registrations in `runtime/src/tools/gateway.ts` and instantiate in `runtime/src/index.ts`.
5. **Run Required Repository Gates:**
   - `(cd runtime && npm run build && npm test)`
   - `(cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew test assembleDebug)`
6. **Commit via Conventional Commits:**
   `feat(tools): implement in-process git and secure toolhost adapter`
