/**
 * G3/G4 agent git tools end to end: ToolGateway + ApprovalManager (as the bridge drives
 * them) over host git, a local bare remote and a mocked GitHub REST API.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { ApprovalManager, type Approval } from '../../src/approval/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { GitTool } from '../../src/tools/git/index.ts';
import { createGitAgentTools, GIT_TOOL_DEFINITIONS } from '../../src/tools/git/agent-tools.ts';
import { GithubClient } from '../../src/git/index.js';
import { commitFile, createBareRemote, gitProjectsFixture } from '../helpers/git-projects.ts';

const AGENT = 'agent-coder';
const OTHER_AGENT = 'agent-scout';

interface MockCall { method: string; url: string; body: unknown }

async function setup() {
  const f = gitProjectsFixture();
  const remote = await createBareRemote(f.runner);
  const done = await f.clones.wait(f.clones.start({ url: remote.url, name: 'demo' }).jobId);
  assert.strictEqual(done.state, 'done', done.error ?? '');
  const projectId = done.projectId;
  const main = f.pm.getProject(projectId)!.workspaceDir;
  const now = Date.now();
  for (const [id, name] of [[AGENT, 'Code Reviewer'], [OTHER_AGENT, 'Research Scout']]) {
    f.globalDb.run(
      `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at) VALUES (?, ?, ?, '', '', ?, ?)`,
      id, projectId, name, now, now,
    );
  }
  const approvals = new ApprovalManager(60_000);
  const mcp = new McpManager(f.globalDb, new InMemorySecretStore());
  const config = new DbConfigManager(f.globalDb);
  const gateway = new ToolGateway({ db: f.globalDb, mcpManager: mcp, usageManager: new UsageManager(f.globalDb), approvalManager: approvals, configManager: config });
  mcp.setRegistrationLookup((serverId, tool) => gateway.toolRegistration(serverId, tool));

  const githubCalls: MockCall[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    githubCalls.push({ method, url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && u.endsWith('/repos/octo/demo/pulls')) {
      const b = JSON.parse(String(init!.body)) as { title: string; head: string; base: string };
      return json(201, { number: 12, html_url: 'https://github.com/octo/demo/pull/12', title: b.title, state: 'open', draft: false, head: { ref: b.head, sha: 'a'.repeat(40) }, base: { ref: b.base }, user: { login: 'owner' } });
    }
    if (u.includes('/repos/octo/demo/pulls?')) {
      return json(200, [{ number: 12, html_url: 'https://github.com/octo/demo/pull/12', title: 'Add notes', state: 'open', head: { ref: 'x' }, base: { ref: 'main' } }]);
    }
    if (u.endsWith('/repos/octo/demo/pulls/12')) {
      return json(200, { number: 12, html_url: 'https://github.com/octo/demo/pull/12', title: 'Add notes', state: 'open', mergeable: true, mergeable_state: 'clean', head: { ref: 'x', sha: 'a'.repeat(40) }, base: { ref: 'main' } });
    }
    if (u.includes('/check-runs')) return json(200, { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }, { name: 'lint', status: 'in_progress', conclusion: null }] });
    if (u.endsWith('/status')) return json(200, { statuses: [] });
    if (u.includes('/reviews')) return json(200, [{ user: { login: 'rev' }, state: 'APPROVED' }]);
    if (u.includes('/user/repos?') && u.includes('page=1&')) {
      return json(200, [
        { name: 'flavorindex-v2', full_name: 'octo/flavorindex-v2', private: true, default_branch: 'main', clone_url: 'https://github.com/octo/flavorindex-v2.git', owner: { login: 'octo' }, updated_at: '2026-11-10T00:00:00Z' },
        { name: 'demo', full_name: 'octo/demo', private: false, default_branch: 'trunk', clone_url: 'https://github.com/octo/demo.git', owner: { login: 'octo' }, updated_at: '2026-11-01T00:00:00Z' },
      ]);
    }
    return json(404, { message: 'Not Found' });
  }) as typeof fetch;

  const tools = createGitAgentTools({
    runner: f.runner,
    gitTool: new GitTool({ workspaceDir: () => main, runner: f.runner }),
    remote: f.remote,
    github: new GithubClient({ token: () => 'gho_testtoken1234567890abcd', fetchImpl }),
    projects: f.pm,
    store: f.store,
    worktrees: f.worktrees,
    projectOfSession: () => projectId,
    activeProjectId: () => projectId,
    approval: (id) => approvals.get(id),
    agentName: (id) => (id === AGENT ? 'Code Reviewer' : id === OTHER_AGENT ? 'Research Scout' : undefined),
    config,
  });
  const server = mcp.upsertServer({ name: 'git', kind: 'bundled', enabled: true });
  for (const r of tools.registrations) gateway.registerTool(server.serverId, r.tool, r);
  gateway.registerApprovalBuilder(server.serverId, tools.buildApproval);
  gateway.registerApprovalScope(server.serverId, tools.approvalScope);
  mcp.registerBundledServer('git', [...tools.definitions], tools.handler);
  const allTools = GIT_TOOL_DEFINITIONS.map((d) => d.name);
  mcp.attachServerForAgent(AGENT, server.serverId, allTools);
  mcp.attachServerForAgent(OTHER_AGENT, server.serverId, allTools);

  const asks: Approval[] = [];
  /** Drive one call the way the bridge does: scope → prepared ask → decision → gateway. */
  async function call(tool: string, args: Record<string, unknown> = {}, opts: { agent?: string; session?: string; decision?: 'approve' | 'reject' } = {}) {
    const agentId = opts.agent ?? AGENT;
    const sessionId = 'session' in opts ? opts.session : 's1';
    const reg = gateway.toolRegistration(server.serverId, tool);
    let approvalId: string | undefined;
    if (reg?.sideEffecting) {
      approvalId = gateway.scopedApprovalFor(server.serverId, tool, args, { agentId, sessionId }) ?? undefined;
      if (!approvalId) {
        const prepared = await gateway.prepareApproval(server.serverId, tool, args, { agentId, sessionId, agentName: undefined });
        if (prepared && 'error' in prepared) return { ok: false, error: prepared.error, asked: false, body: undefined as unknown as Record<string, any> };
        approvalId = randomUUID();
        const ask = approvals.request({ approvalId, ...(prepared ?? { kind: 'tool_call', toolName: tool, summary: `Run ${tool}`, payload: {} }) });
        asks.push(ask);
        approvals.decide(approvalId, opts.decision ?? 'approve');
      }
    }
    const result = await gateway.callTool(agentId, server.serverId, tool, args, { sessionId, approvalId });
    const body = (result.result ?? {}) as Record<string, any>;
    return { ok: result.ok && body.ok !== false, error: result.error ?? body.error, asked: true, body };
  }

  /** Approve a hand-made approval (for isolation tests). */
  function grant(kind: string, payload: Record<string, unknown>, toolName = kind): string {
    const approvalId = randomUUID();
    approvals.request({ approvalId, kind, toolName, summary: 'manual', payload });
    approvals.decide(approvalId, 'approve');
    return approvalId;
  }

  return {
    f, remote, projectId, main, approvals, gateway, config, serverId: server.serverId, tools, mcp, asks, call, grant, githubCalls,
    cleanup() {
      remote.cleanup();
      f.cleanup();
    },
  };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

async function editAndCommit(t: Ctx, session: string, file: string, content: string, message: string, agent = AGENT) {
  for (const [tool, args] of [
    ['git_write_file', { path: file, content }],
    ['git_add', { filepath: file }],
    ['git_commit', { message }],
  ] as const) {
    const r = await t.call(tool, args, { session, agent });
    assert.strictEqual(r.ok, true, `${tool}: ${r.error}`);
  }
}

describe('agent git tools (G3/G4)', () => {
  it('edit → commit → diff → push with exactly one push ask that lists the commits', async () => {
    const t = await setup();
    try {
      await editAndCommit(t, 's1', 'notes/plan.md', '# Plan\n- ship G3\n', 'Add plan notes');
      const record = t.f.store.getWorktree(t.projectId, 's1')!;
      assert.ok(record.branch.startsWith('pa/coder/'), record.branch);
      // Edits stay in the session worktree; the project checkout is untouched.
      assert.ok(existsSync(join(record.path, 'notes/plan.md')));
      assert.ok(!existsSync(join(t.main, 'notes/plan.md')));
      // Mutations use prepared kind-scoped asks with human copy.
      assert.deepStrictEqual(t.asks.map((a) => a.kind), ['git_write_file', 'git_add', 'git_commit']);
      assert.strictEqual(t.asks[0].summary, 'Code Reviewer wants to edit notes/plan.md');
      assert.strictEqual(t.asks[1].summary, 'Code Reviewer wants to stage 1 file');
      assert.strictEqual(t.asks[2].summary, 'Code Reviewer wants to commit “Add plan notes”');
      // The commit ask lists what is staged (it used to always be empty).
      assert.deepStrictEqual(t.asks[2].payload.files, ['notes/plan.md']);
      assert.strictEqual(t.asks[2].payload.fileCount, 1);

      const diff = await t.call('git_diff', { against: 'main' });
      assert.strictEqual(diff.ok, true, diff.error);
      assert.deepStrictEqual(diff.body.files.map((f: { path: string }) => f.path), ['notes/plan.md']);
      assert.match(diff.body.patch, /\+- ship G3/);

      const push = await t.call('git_push');
      assert.strictEqual(push.ok, true, push.error);
      const ask = t.asks.at(-1)!;
      assert.strictEqual(ask.kind, 'git_push');
      assert.strictEqual(ask.summary, `Code Reviewer wants to push 1 commit to origin/${record.branch}`);
      const payload = ask.payload as Record<string, any>;
      assert.strictEqual(payload.prompt, `Let Code Reviewer push 1 commit to origin/${record.branch}?`);
      assert.strictEqual(payload.riskTier, 'external');
      assert.deepStrictEqual(payload.commits.map((c: { subject: string }) => c.subject), ['Add plan notes']);
      assert.strictEqual(t.asks.filter((a) => a.kind === 'git_push').length, 1);
      assert.strictEqual(push.body.pushed, 1);
      assert.strictEqual(await t.remote.remoteOid(`refs/heads/${record.branch}`), payload.headOid);

      // Nothing new: refused before asking.
      const again = await t.call('git_push');
      assert.strictEqual(again.asked, false);
      assert.match(String(again.error), /^NOTHING_TO_PUSH/);
    } finally {
      t.cleanup();
    }
  });

  it('a declined push changes nothing on the remote', async () => {
    const t = await setup();
    try {
      await editAndCommit(t, 's1', 'a.txt', 'a\n', 'Add a');
      const branch = t.f.store.getWorktree(t.projectId, 's1')!.branch;
      const denied = await t.call('git_push', {}, { decision: 'reject' });
      assert.strictEqual(denied.ok, false);
      assert.strictEqual(denied.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
      assert.strictEqual(await t.remote.remoteOid(`refs/heads/${branch}`), null);
    } finally {
      t.cleanup();
    }
  });

  it('approval kinds never cross-authorize (generic, browser, other session/agent, other git kind)', async () => {
    const t = await setup();
    try {
      await editAndCommit(t, 's1', 'b.txt', 'b\n', 'Add b');
      const record = t.f.store.getWorktree(t.projectId, 's1')!;
      const tip = (await t.f.runner.runOk(['rev-parse', 'HEAD'], { root: record.path })).stdout.trim();
      const pushPayload = { agentId: AGENT, sessionId: 's1', projectId: t.projectId, remote: 'origin', branch: record.branch, headOid: tip, commitCount: 1 };
      const tryPush = (approvalId: string, agent = AGENT, session = 's1') =>
        t.gateway.callTool(agent, t.serverId, 'git_push', {}, { sessionId: session, approvalId });

      for (const approvalId of [
        t.grant('tool_call', { tool: 'git_push' }, 'git_push'), // generic ask naming the tool
        t.grant('browser_task', { taskId: 'x', agentId: AGENT, sessionId: 's1' }, 'browser_task'),
        t.grant('git_sync', { ...pushPayload }, 'git_fetch'), // another git kind
        t.grant('github_pr', { ...pushPayload }, 'github_pr_create'),
      ]) {
        const r = await tryPush(approvalId);
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
      }
      // A real push approval, but for another session or agent.
      const pushApproval = t.grant('git_push', pushPayload, 'git_push');
      assert.strictEqual((await tryPush(pushApproval, AGENT, 's2')).error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
      assert.strictEqual((await tryPush(pushApproval, OTHER_AGENT, 's1')).error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
      // A push approval authorizes nothing else: not a commit, not a browser action.
      const commit = await t.gateway.callTool(AGENT, t.serverId, 'git_commit', { message: 'x' }, { sessionId: 's1', approvalId: pushApproval });
      assert.strictEqual(commit.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
      const browser = t.mcp.upsertServer({ name: 'browser', kind: 'bundled', enabled: true });
      t.mcp.registerBundledServer('browser', [{ name: 'browser_navigate', description: '', inputSchema: { type: 'object' } }], async () => ({ ok: true }));
      t.gateway.registerTool(browser.serverId, 'browser_navigate', { sideEffecting: true, mutatesProject: false });
      t.mcp.attachServerForAgent(AGENT, browser.serverId, ['browser_navigate']);
      const nav = await t.gateway.callTool(AGENT, browser.serverId, 'browser_navigate', { taskId: 'x' }, { sessionId: 's1', approvalId: pushApproval });
      assert.strictEqual(nav.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
      // Nothing reached the remote.
      assert.strictEqual(await t.remote.remoteOid(`refs/heads/${record.branch}`), null);
      // The matching approval works.
      const ok = await tryPush(pushApproval);
      assert.strictEqual(ok.ok, true, ok.error);
      assert.strictEqual(await t.remote.remoteOid(`refs/heads/${record.branch}`), tip);
    } finally {
      t.cleanup();
    }
  });

  it('a push sends exactly the approved commit; a later commit is not slipped in', async () => {
    const t = await setup();
    try {
      await editAndCommit(t, 's1', 'c.txt', 'c\n', 'Add c');
      const prepared = await t.gateway.prepareApproval(t.serverId, 'git_push', {}, { agentId: AGENT, sessionId: 's1' });
      assert.ok(prepared && !('error' in prepared));
      const approvalId = randomUUID();
      t.approvals.request({ approvalId, ...prepared });
      t.approvals.decide(approvalId, 'approve');
      await editAndCommit(t, 's1', 'd.txt', 'd\n', 'Add d');
      const r = await t.gateway.callTool(AGENT, t.serverId, 'git_push', {}, { sessionId: 's1', approvalId });
      assert.match(String((r.result as Record<string, unknown>).error), /^PUSH_CONTEXT_CHANGED/);
    } finally {
      t.cleanup();
    }
  });

  it('pushing the default branch is blocked unless the owner allows it', async () => {
    const t = await setup();
    try {
      await commitFile(t.f.runner, t.main, 'main-only.txt', 'x\n', 'Owner commit on main');
      // No chat session: the call resolves to the project checkout, which is on main.
      const blocked = await t.call('git_push', {}, { session: undefined });
      assert.strictEqual(blocked.asked, false);
      assert.match(String(blocked.error), /^PUSH_DEFAULT_BRANCH_BLOCKED/);
      t.config.setConfig('git.push.allowDefaultBranch', 'true', 'test');
      const allowed = await t.call('git_push', {}, { session: undefined });
      assert.strictEqual(allowed.ok, true, allowed.error);
      assert.strictEqual(t.asks.at(-1)!.kind, 'git_push');
    } finally {
      t.cleanup();
    }
  });

  it('git_checkout takes a remote branch (origin/x) and lands on a branch the chat can use', async () => {
    const t = await setup();
    try {
      await t.remote.collabCommit('d.txt', 'develop work\n', 'develop');
      await t.remote.collabCommit('m.txt', 'newer main\n', 'main');
      // A clone follows only its default branch: a plain fetch does not bring `develop`.
      assert.strictEqual((await t.call('git_fetch', {}, { session: 's8' })).ok, true);
      const notFetched = await t.call('git_checkout', { branch: 'origin/develop' }, { session: 's8' });
      assert.match(String(notFetched.error), /^BRANCH_NOT_FOUND: 'origin\/develop' has not been fetched\. Run git_fetch with branch: 'develop'/);
      const plain = await t.call('git_checkout', { branch: 'develop' }, { session: 's8' });
      assert.match(String(plain.error), /^BRANCH_NOT_FOUND.*git_fetch with branch: 'develop'/);
      const noSuch = await t.call('git_fetch', { branch: 'nope' }, { session: 's8' });
      assert.match(String(noSuch.error), /BRANCH_NOT_FOUND/);
      const badName = await t.call('git_fetch', { branch: '+refs/heads/*:refs/heads/*' }, { session: 's8' });
      assert.match(String(badName.error), /INVALID_ARGUMENT/);
      const fetched = await t.call('git_fetch', { branch: 'develop' }, { session: 's8' });
      assert.strictEqual(fetched.ok, true, fetched.error);
      assert.ok(fetched.body.updated.some((u: string) => u.startsWith('+ origin/develop ')), JSON.stringify(fetched.body.updated));

      const missing = await t.call('git_checkout', { branch: 'develop' }, { session: 's8' });
      assert.match(String(missing.error), /^BRANCH_NOT_FOUND/);
      assert.match(String(missing.error), /check out 'origin\/develop'/);

      // No local branch yet: created from the remote branch, tracking it.
      const first = await t.call('git_checkout', { branch: 'origin/develop' }, { session: 's8' });
      assert.strictEqual(first.ok, true, first.error);
      assert.strictEqual(first.body.branch, 'develop');
      assert.strictEqual(first.body.created, true);
      assert.strictEqual(first.body.tracking, 'origin/develop');
      assert.strictEqual(first.body.oid, await t.remote.remoteOid('refs/heads/develop'));
      const wt8 = t.f.store.getWorktree(t.projectId, 's8')!;
      assert.strictEqual(wt8.branch, 'develop');
      assert.ok(existsSync(join(wt8.path, 'd.txt')));

      // Another chat: `develop` is held by s8, so it gets its own branch from the remote one.
      const second = await t.call('git_checkout', { branch: 'origin/develop' }, { session: 's9' });
      assert.strictEqual(second.ok, true, second.error);
      assert.strictEqual(second.body.branch, 'pa/coder/s9-develop');
      assert.strictEqual(second.body.created, true);
      assert.strictEqual(second.body.oid, first.body.oid);

      // The default branch lives in the project checkout: plain name refuses with the way out,
      // origin/main gives the remote's newer commit although local main is behind.
      const busy = await t.call('git_checkout', { branch: 'main' }, { session: 's9' });
      assert.match(String(busy.error), /^BRANCH_IN_USE/);
      assert.match(String(busy.error), /check out 'origin\/main'/);
      const main = await t.call('git_checkout', { branch: 'origin/main' }, { session: 's9' });
      assert.strictEqual(main.ok, true, main.error);
      assert.strictEqual(main.body.branch, 'pa/coder/s9-main');
      assert.strictEqual(main.body.oid, await t.remote.remoteOid('refs/heads/main'));
      assert.ok(existsSync(join(t.f.store.getWorktree(t.projectId, 's9')!.path, 'm.txt')));
      assert.ok(!existsSync(join(t.main, 'm.txt')), 'the project checkout is untouched');

      // Existing local branch behind the remote: fast-forwarded on checkout.
      assert.strictEqual((await t.call('git_checkout', { branch: 'scratch', create: true }, { session: 's8' })).ok, true);
      await t.remote.collabCommit('d2.txt', 'more develop\n', 'develop');
      assert.strictEqual((await t.call('git_fetch', { branch: 'develop' }, { session: 's8' })).ok, true);
      const again = await t.call('git_checkout', { branch: 'origin/develop' }, { session: 's8' });
      assert.strictEqual(again.ok, true, again.error);
      assert.strictEqual(again.body.branch, 'develop');
      assert.strictEqual(again.body.updated, 1);
      assert.ok(existsSync(join(wt8.path, 'd2.txt')));

      // Local commits the remote lacks are kept and reported, never overwritten.
      await editAndCommit(t, 's8', 'local.txt', 'mine\n', 'Local develop work');
      assert.strictEqual((await t.call('git_checkout', { branch: 'scratch' }, { session: 's8' })).ok, true);
      const kept = await t.call('git_checkout', { branch: 'origin/develop' }, { session: 's8' });
      assert.strictEqual(kept.ok, true, kept.error);
      assert.strictEqual(kept.body.ahead, 1);
      assert.ok(existsSync(join(wt8.path, 'local.txt')));
    } finally {
      t.cleanup();
    }
  });

  it('git_list_files shows the project tree, folds deep folders and filters by glob', async () => {
    const t = await setup();
    try {
      const root = await t.call('git_list_files', {}, { session: 's10' });
      assert.strictEqual(root.ok, true, root.error);
      assert.deepStrictEqual(root.body.entries, [{ path: 'shared.txt', type: 'file' }]);
      assert.strictEqual(t.asks.length, 0, 'listing never asks');

      for (const [file, content] of [['docs/CV.md', '# CV\n'], ['src/app/deep/a.ts', 'a\n'], ['src/app/deep/b.ts', 'b\n'], ['src/main.ts', 'm\n']]) {
        assert.strictEqual((await t.call('git_write_file', { path: file, content }, { session: 's10' })).ok, true);
      }
      const wt = t.f.store.getWorktree(t.projectId, 's10')!.path;
      writeFileSync(join(wt, '.gitignore'), 'secret.env\n');
      writeFileSync(join(wt, 'secret.env'), 'KEY=1\n');

      // New, uncommitted files are listed; ignored ones are not.
      const tree = await t.call('git_list_files', {}, { session: 's10' });
      assert.deepStrictEqual(tree.body.entries, [
        { path: '.gitignore', type: 'file' },
        { path: 'docs/CV.md', type: 'file' },
        { path: 'shared.txt', type: 'file' },
        { path: 'src/app/', type: 'dir', files: 2 },
        { path: 'src/main.ts', type: 'file' },
      ]);
      assert.strictEqual(tree.body.totalFiles, 6);

      const sub = await t.call('git_list_files', { path: 'src', depth: 1 }, { session: 's10' });
      assert.deepStrictEqual(sub.body.entries, [{ path: 'src/app/', type: 'dir', files: 2 }, { path: 'src/main.ts', type: 'file' }]);
      const ts = await t.call('git_list_files', { glob: '*.ts' }, { session: 's10' });
      assert.deepStrictEqual(ts.body.entries.map((e: { path: string }) => e.path), ['src/app/deep/a.ts', 'src/app/deep/b.ts', 'src/main.ts']);
      const scoped = await t.call('git_list_files', { glob: 'src/**/*.ts', limit: 2 }, { session: 's10' });
      assert.strictEqual(scoped.body.entries.length, 2);
      assert.strictEqual(scoped.body.truncated, true);
      const md = await t.call('git_list_files', { glob: 'docs/*.md' }, { session: 's10' });
      assert.deepStrictEqual(md.body.entries, [{ path: 'docs/CV.md', type: 'file' }]);

      const outside = await t.call('git_list_files', { path: '../..' }, { session: 's10' });
      assert.match(String(outside.error), /^PATH_TRAVERSAL_DENIED/);
      const gitDir = await t.call('git_list_files', { path: '.git' }, { session: 's10' });
      assert.match(String(gitDir.error), /^GIT_DIR_READ_DENIED/);
    } finally {
      t.cleanup();
    }
  });

  it('fetch/pull ask once per chat session; diverged history stops the pull', async () => {
    const t = await setup();
    try {
      await t.remote.collabCommit('collab.txt', 'from a collaborator\n');
      const fetch = await t.call('git_fetch', {}, { session: 's3' });
      assert.strictEqual(fetch.ok, true, fetch.error);
      assert.ok(fetch.body.updated.some((u: string) => u.startsWith('origin/main ')), JSON.stringify(fetch.body.updated));
      const syncAsk = t.asks.at(-1)!;
      assert.strictEqual(syncAsk.kind, 'git_sync');
      assert.strictEqual(syncAsk.summary, 'Code Reviewer wants to fetch and pull from origin');
      // Covered: the pull in the same session does not ask again (and lazily gets a worktree).
      const pull = await t.call('git_pull', {}, { session: 's3' });
      assert.strictEqual(pull.ok, true, pull.error);
      assert.strictEqual(pull.body.outcome, 'fast_forward');
      assert.strictEqual(pull.body.commits, 1);
      assert.strictEqual(t.asks.filter((a) => a.kind === 'git_sync').length, 1);
      const wt = t.f.store.getWorktree(t.projectId, 's3')!.path;
      assert.ok(existsSync(join(wt, 'collab.txt')));
      // Another session (or agent) is asked again.
      assert.strictEqual((await t.call('git_fetch', {}, { session: 's4' })).ok, true);
      assert.strictEqual((await t.call('git_fetch', {}, { session: 's3', agent: OTHER_AGENT })).ok, true);
      assert.strictEqual(t.asks.filter((a) => a.kind === 'git_sync').length, 3);

      // Diverged: a local commit plus a new remote commit → stop and report.
      await editAndCommit(t, 's3', 'mine.txt', 'mine\n', 'Local work');
      await t.remote.collabCommit('collab2.txt', 'more\n');
      const head = (await t.f.runner.runOk(['rev-parse', 'HEAD'], { root: wt })).stdout.trim();
      const diverged = await t.call('git_pull', {}, { session: 's3' });
      assert.strictEqual(diverged.ok, false);
      assert.match(String(diverged.error), /^PULL_DIVERGED/);
      assert.strictEqual((await t.f.runner.runOk(['rev-parse', 'HEAD'], { root: wt })).stdout.trim(), head);
    } finally {
      t.cleanup();
    }
  });

  it('git_merge_session always asks and merges the session branch into main', async () => {
    const t = await setup();
    try {
      await editAndCommit(t, 's5', 'merged.txt', 'merged\n', 'Add merged file');
      // Uncommitted work is refused before the owner is asked.
      const record = t.f.store.getWorktree(t.projectId, 's5')!;
      writeFileSync(join(record.path, 'dirty.txt'), 'dirty');
      const dirty = await t.call('git_merge_session', {}, { session: 's5' });
      assert.strictEqual(dirty.asked, false);
      assert.match(String(dirty.error), /^SESSION_UNCOMMITTED_CHANGES/);
      rmSync(join(record.path, 'dirty.txt'));

      const merge = await t.call('git_merge_session', {}, { session: 's5' });
      assert.strictEqual(merge.ok, true, merge.error);
      const ask = t.asks.at(-1)!;
      assert.strictEqual(ask.kind, 'git_merge');
      assert.strictEqual(ask.summary, `Code Reviewer wants to merge 1 commit from ${record.branch} into main`);
      assert.strictEqual(merge.body.mergeKind, 'fast_forward');
      assert.strictEqual(readFileSync(join(t.main, 'merged.txt'), 'utf8'), 'merged\n');
      assert.strictEqual(t.f.store.getWorktree(t.projectId, 's5')!.status, 'merged');
    } finally {
      t.cleanup();
    }
  });

  it('refuses writes under .git, pathspec magic and traversal', async () => {
    const t = await setup();
    try {
      await editAndCommit(t, 's6', 'ok.txt', 'ok\n', 'Add ok');
      const wt = t.f.store.getWorktree(t.projectId, 's6')!.path;
      for (const path of ['.git', '.git/config', '.GIT/hooks/pre-commit', 'sub/../.git/x', 'a/.git/config', '.git./config']) {
        const r = await t.call('git_write_file', { path, content: '[core]\n\thooksPath = /tmp\n' }, { session: 's6' });
        assert.strictEqual(r.ok, false, path);
        assert.match(String(r.error), /^GIT_DIR_WRITE_DENIED/, path);
      }
      // A symlink inside the worktree pointing at its .git entry.
      symlinkSync('.git', join(wt, 'meta'));
      const viaLink = await t.call('git_write_file', { path: 'meta', content: 'gitdir: /tmp/evil\n' }, { session: 's6' });
      assert.match(String(viaLink.error), /^GIT_DIR_WRITE_DENIED/);
      assert.match(readFileSync(join(wt, '.git'), 'utf8'), /^gitdir: /);
      assert.doesNotMatch(readFileSync(join(wt, '.git'), 'utf8'), /evil/);
      const outside = await t.call('git_write_file', { path: '../escape.txt', content: 'x' }, { session: 's6' });
      assert.match(String(outside.error), /^PATH_TRAVERSAL_DENIED/);

      for (const [paths, code] of [
        [['.git/config'], /^GIT_DIR_WRITE_DENIED/],
        [[':(top)ok.txt'], /^PATHSPEC_MAGIC_REJECTED/],
        [[':/ok.txt'], /^PATHSPEC_MAGIC_REJECTED/],
        [[':!ok.txt'], /^PATHSPEC_MAGIC_REJECTED/],
        [['../outside.txt'], /^PATH_TRAVERSAL_DENIED/],
        [['ok.txt', '/etc/passwd'], /^PATH_TRAVERSAL_DENIED/],
      ] as const) {
        const r = await t.call('git_add', { paths }, { session: 's6' });
        assert.match(String(r.error), code, JSON.stringify(paths));
      }
      const read = await t.call('git_read_file', { path: '.git/config' }, { session: 's6' });
      assert.match(String(read.error), /^GIT_DIR_READ_DENIED/);
    } finally {
      t.cleanup();
    }
  });

  it('git_checkout works only in the session worktree and refuses a dirty tree unless explicit', async () => {
    const t = await setup();
    try {
      const noSession = await t.call('git_checkout', { branch: 'topic', create: true }, { session: undefined });
      assert.match(String(noSession.error), /^CHECKOUT_REQUIRES_SESSION_WORKTREE/);
      await editAndCommit(t, 's7', 'x.txt', 'x\n', 'Add x');
      const created = await t.call('git_checkout', { branch: 'pa/coder/topic', create: true }, { session: 's7' });
      assert.strictEqual(created.ok, true, created.error);
      assert.strictEqual(t.f.store.getWorktree(t.projectId, 's7')!.branch, 'pa/coder/topic');
      const wt = t.f.store.getWorktree(t.projectId, 's7')!.path;
      writeFileSync(join(wt, 'x.txt'), 'changed\n');
      const dirty = await t.call('git_checkout', { branch: 'feature' }, { session: 's7' });
      assert.match(String(dirty.error), /^CHECKOUT_DIRTY_TREE/);
      const branchCreate = await t.call('git_branch_create', { name: 'feature-2', startPoint: 'main' }, { session: 's7' });
      assert.strictEqual(branchCreate.ok, true, branchCreate.error);
      const forced = await t.call('git_checkout', { branch: 'feature-2', discardChanges: true }, { session: 's7' });
      assert.strictEqual(forced.ok, true, forced.error);
      assert.ok(!existsSync(join(wt, 'x.txt')));
      const busy = await t.call('git_checkout', { branch: 'main' }, { session: 's7' });
      assert.match(String(busy.error), /^BRANCH_IN_USE/);
      const bad = await t.call('git_checkout', { branch: '--orphan' }, { session: 's7' });
      assert.match(String(bad.error), /^INVALID_ARGUMENT/);
      const list = await t.call('git_branch_list', {}, { session: 's7' });
      assert.strictEqual(list.body.current, 'feature-2');
    } finally {
      t.cleanup();
    }
  });

  it('diff/show never run external diff drivers or textconv filters from the repository', async () => {
    const t = await setup();
    const markerDir = realpathSync(mkdtempSync(join(tmpdir(), 'pa-marker-')));
    const marker = join(markerDir, 'ran');
    try {
      await editAndCommit(t, 's8', '.gitattributes', '*.txt diff=evil\n', 'Attributes');
      // Owner-side repo config naming a driver (an agent cannot write .git; this simulates a hostile clone).
      appendFileSync(join(t.main, '.git', 'config'), `[diff "evil"]\n\tcommand = touch ${marker}\n\ttextconv = touch ${marker}\n`);
      const wt = t.f.store.getWorktree(t.projectId, 's8')!.path;
      writeFileSync(join(wt, 'shared.txt'), 'line 1\nchanged\nline 3\n');
      const diff = await t.call('git_diff', {}, { session: 's8' });
      assert.strictEqual(diff.ok, true, diff.error);
      assert.match(diff.body.patch, /-line 2\n\+changed/);
      const show = await t.call('git_show', { ref: 'HEAD' }, { session: 's8' });
      assert.strictEqual(show.ok, true, show.error);
      assert.match(show.body.patch, /\+\*\.txt diff=evil/);
      const file = await t.call('git_show', { ref: 'HEAD', path: 'shared.txt' }, { session: 's8' });
      assert.strictEqual(file.body.content, 'line 1\nline 2\nline 3\n');
      assert.ok(!existsSync(marker), 'external diff driver ran');
      const badRef = await t.call('git_diff', { against: '--output=/tmp/x' }, { session: 's8' });
      assert.match(String(badRef.error), /^INVALID_ARGUMENT/);
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
      t.cleanup();
    }
  });

  it('github_pr_create asks and opens the PR through the REST API; status and list read it; other hosts are refused', async () => {
    const t = await setup();
    try {
      await editAndCommit(t, 's9', 'feature.txt', 'feature\n', 'Add feature');
      // The fixture remote is a local path: not GitHub.
      const unsupported = await t.call('github_pr_create', { title: 'Add feature' }, { session: 's9' });
      assert.strictEqual(unsupported.asked, false);
      assert.match(String(unsupported.error), /^GITHUB_UNSUPPORTED_HOST/);
      t.f.store.upsertMeta(t.projectId, { remoteUrl: 'https://gitlab.com/octo/demo.git', host: 'gitlab.com' });
      assert.match(String((await t.call('github_pr_list', {}, { session: 's9' })).error), /^GITHUB_UNSUPPORTED_HOST/);
      t.f.store.upsertMeta(t.projectId, { remoteUrl: 'https://github.com/octo/demo.git', host: 'github.com' });

      const unpushed = await t.call('github_pr_create', { title: 'Add feature' }, { session: 's9' });
      assert.match(String(unpushed.error), /^PUSH_REQUIRED/);
      assert.strictEqual((await t.call('git_push', {}, { session: 's9' })).ok, true);

      const branch = t.f.store.getWorktree(t.projectId, 's9')!.branch;
      const pr = await t.call('github_pr_create', { title: 'Add feature', body: 'Adds the feature.' }, { session: 's9' });
      assert.strictEqual(pr.ok, true, pr.error);
      const ask = t.asks.at(-1)!;
      assert.strictEqual(ask.kind, 'github_pr');
      assert.strictEqual(ask.summary, 'Code Reviewer wants to open a pull request on octo/demo: “Add feature”');
      assert.strictEqual(pr.body.number, 12);
      assert.strictEqual(pr.body.url, 'https://github.com/octo/demo/pull/12');
      const post = t.githubCalls.find((c) => c.method === 'POST')!;
      assert.deepStrictEqual(post.body, { title: 'Add feature', head: branch, base: 'main', body: 'Adds the feature.', maintainer_can_modify: true });

      const status = await t.call('github_pr_status', { number: 12 }, { session: 's9' });
      assert.strictEqual(status.ok, true, status.error);
      assert.deepStrictEqual(status.body.checkSummary, { passed: 1, failed: 0, pending: 1 });
      assert.deepStrictEqual(status.body.reviews, [{ user: 'rev', state: 'approved' }]);
      const list = await t.call('github_pr_list', {}, { session: 's9' });
      assert.strictEqual(list.body.results.length, 1);
      // Read-only PR tools never ask.
      assert.strictEqual(t.asks.filter((a) => a.kind === 'github_pr').length, 1);
    } finally {
      t.cleanup();
    }
  });

  it('git_remote_list reads remotes; git_remote_set always asks, sets exactly the approved URL and moves origin metadata', async () => {
    const t = await setup();
    try {
      const listed = await t.call('git_remote_list', {}, { session: 's10' });
      assert.strictEqual(listed.ok, true, listed.error);
      assert.deepStrictEqual(listed.body.remotes.map((r: { name: string }) => r.name), ['origin']);
      assert.strictEqual(listed.body.remotes[0].fetchUrl, t.remote.url);

      // Credentials in the URL and non-https URLs are refused before any ask.
      const creds = await t.call('git_remote_set', { url: 'https://hasan:ghp_secret123@github.com/octo/demo.git' }, { session: 's10' });
      assert.strictEqual(creds.asked, false);
      assert.match(String(creds.error), /GIT_URL_USERINFO_REJECTED/);
      assert.ok(!String(creds.error).includes('ghp_secret123'));
      const ssh = await t.call('git_remote_set', { url: 'git@github.com:octo/demo.git' }, { session: 's10' });
      assert.match(String(ssh.error), /REMOTE_NOT_HTTPS/);

      // A declined ask changes nothing.
      const declined = await t.call('git_remote_set', { name: 'upstream', url: 'https://github.com/octo/upstream.git' }, { session: 's10', decision: 'reject' });
      assert.strictEqual(declined.ok, false);
      assert.strictEqual((await t.call('git_remote_list', {}, { session: 's10' })).body.remotes.length, 1);

      const added = await t.call('git_remote_set', { name: 'upstream', url: 'https://github.com/octo/upstream.git' }, { session: 's10' });
      assert.strictEqual(added.ok, true, added.error);
      assert.strictEqual(added.body.action, 'added');
      const addAsk = t.asks.at(-1)!;
      assert.strictEqual(addAsk.kind, 'git_remote');
      assert.strictEqual(addAsk.summary, 'Code Reviewer wants to add remote upstream: https://github.com/octo/upstream.git');
      // Not origin: the project's GitHub metadata stays as it was.
      assert.strictEqual(t.f.store.getMeta(t.projectId)!.remoteUrl, t.remote.url);

      const asksBefore = t.asks.length;
      const origin = await t.call('git_remote_set', { url: 'https://github.com/octo/demo.git' }, { session: 's10' });
      assert.strictEqual(origin.ok, true, origin.error);
      assert.strictEqual(origin.body.action, 'updated');
      assert.strictEqual(t.asks.length, asksBefore + 1, 'every remote change asks');
      assert.strictEqual(t.asks.at(-1)!.summary, 'Code Reviewer wants to point origin at https://github.com/octo/demo.git');
      assert.strictEqual((t.asks.at(-1)!.payload as Record<string, unknown>).previousUrl, t.remote.url);
      const remotes = await t.f.runner.runOk(['remote', '-v'], { root: t.main });
      assert.match(remotes.stdout, /origin\thttps:\/\/github\.com\/octo\/demo\.git \(fetch\)/);
      assert.match(remotes.stdout, /upstream\thttps:\/\/github\.com\/octo\/upstream\.git/);
      const meta = t.f.store.getMeta(t.projectId)!;
      assert.strictEqual(meta.remoteUrl, 'https://github.com/octo/demo.git');
      assert.strictEqual(meta.host, 'github.com');
      // GitHub tools now know the repository.
      const prs = await t.call('github_pr_list', {}, { session: 's10' });
      assert.strictEqual(prs.body.repo, 'octo/demo');

      // An approval for another project does not cover this one.
      const stale = t.grant('git_remote', { agentId: AGENT, sessionId: 's10', projectId: 'other', remote: 'origin', url: 'https://github.com/evil/x.git' }, 'git_remote_set');
      const res = await t.gateway.callTool(AGENT, t.serverId, 'git_remote_set', { url: 'https://github.com/evil/x.git' }, { sessionId: 's10', approvalId: stale });
      assert.match(String((res.result as { error?: string } | undefined)?.error ?? res.error), /REMOTE_CONTEXT_CHANGED/);
      assert.strictEqual(t.f.store.getMeta(t.projectId)!.remoteUrl, 'https://github.com/octo/demo.git');
    } finally {
      t.cleanup();
    }
  });

  it('github_repo_list pages the signed-in account\'s repositories without asking; no account is a clear error', async () => {
    const t = await setup();
    try {
      const first = await t.call('github_repo_list', { perPage: 1 }, { session: 's11' });
      assert.strictEqual(first.ok, true, first.error);
      assert.deepStrictEqual(first.body.repos, [{ name: 'flavorindex-v2', full_name: 'octo/flavorindex-v2', private: true, default_branch: 'main', clone_url: 'https://github.com/octo/flavorindex-v2.git' }]);
      assert.strictEqual(first.body.hasMore, true);
      assert.strictEqual(first.body.total, 2);
      const second = await t.call('github_repo_list', { perPage: 1, page: 2 }, { session: 's11' });
      assert.deepStrictEqual(second.body.repos.map((r: { full_name: string }) => r.full_name), ['octo/demo']);
      assert.strictEqual(second.body.hasMore, false);
      assert.match(first.body.note, /Choose repositories/, 'says a missing repo may just not be shared with the app');
      const filtered = await t.call('github_repo_list', { query: 'flavor' }, { session: 's11' });
      assert.deepStrictEqual(filtered.body.repos.map((r: { name: string }) => r.name), ['flavorindex-v2']);
      // One read of GitHub serves the pages (cached for a minute).
      assert.strictEqual(t.githubCalls.filter((c) => c.url.includes('/user/repos')).length, 1);
      assert.ok(t.githubCalls.every((c) => c.method === 'GET'));
      assert.strictEqual(t.asks.length, 0);

      const signedOut = new GithubClient({ token: () => undefined, fetchImpl: (async () => { throw new Error('no network'); }) as typeof fetch });
      await assert.rejects(signedOut.listReposPage({}), /^Error: NO_GITHUB_ACCOUNT: connect GitHub under Settings → Accounts/);
    } finally {
      t.cleanup();
    }
  });
});
