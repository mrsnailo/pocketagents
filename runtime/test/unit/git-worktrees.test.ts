import { describe, it } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sessionBranchName, slugify, WorktreeError } from '../../src/git/index.js';
import { commitFile, createSourceRepo, gitProjectsFixture } from '../helpers/git-projects.ts';

type Fixture = ReturnType<typeof gitProjectsFixture>;

/** Clone a fresh local source into a project and return its id + main checkout. */
async function clonedProject(f: Fixture, files: Record<string, string> = { 'shared.txt': 'line 1\nline 2\nline 3\n' }) {
  const src = await createSourceRepo(f.runner, files);
  const done = await f.clones.wait(f.clones.start({ url: src.url, name: `p-${Math.random().toString(36).slice(2, 8)}` }).jobId);
  assert.strictEqual(done.state, 'done', done.error ?? '');
  const project = f.pm.getProject(done.projectId)!;
  return { projectId: project.id, main: project.workspaceDir, src };
}

async function branchExists(f: Fixture, dir: string, branch: string): Promise<boolean> {
  return (await f.runner.run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { root: dir })).code === 0;
}

describe('session branch naming', () => {
  it('builds pa/<agent>/<session8>-<topic>', () => {
    assert.strictEqual(slugify('Fix the  README!', 24, 'x'), 'fix-the-readme');
    assert.strictEqual(slugify('***', 24, 'x'), 'x');
    assert.strictEqual(sessionBranchName('agent-lead-gen', '3f2a9c1e-aaaa-bbbb', 'Fix README'), 'pa/lead-gen/3f2a9c1e-fix-readme');
    assert.strictEqual(sessionBranchName(undefined, 's', undefined), 'pa/agent/s-work');
  });
});

describe('session worktrees (host git)', () => {
  it('read-only calls use the main checkout; the first mutating call creates the worktree lazily', async () => {
    const f = gitProjectsFixture({ worktrees: { sessionTitle: () => 'Edit shared file' } });
    const { projectId, main, src } = await clonedProject(f);
    try {
      assert.strictEqual(await f.worktrees.resolveRoot({ projectId, sessionId: 's-one', agentId: 'agent-coder', mutating: false }), main);
      assert.strictEqual(f.store.getWorktree(projectId, 's-one'), null);
      const wt = await f.worktrees.resolveRoot({ projectId, sessionId: 's-one', agentId: 'agent-coder', mutating: true });
      assert.strictEqual(wt, join(f.workspacesRoot, projectId, 'sessions', 's-one'));
      const record = f.store.getWorktree(projectId, 's-one')!;
      assert.strictEqual(record.status, 'active');
      assert.strictEqual(record.branch, 'pa/coder/sone-edit-shared-file');
      assert.strictEqual(record.baseBranch, 'main');
      assert.strictEqual(readFileSync(join(wt, 'shared.txt'), 'utf8'), 'line 1\nline 2\nline 3\n');
      // Subsequent calls of the same session (read or write) resolve to the worktree.
      assert.strictEqual(await f.worktrees.resolveRoot({ projectId, sessionId: 's-one', mutating: false }), wt);
      // No session / non-git project / invalid id → main checkout.
      assert.strictEqual(await f.worktrees.resolveRoot({ projectId, mutating: true }), main);
      assert.strictEqual(await f.worktrees.resolveRoot({ projectId, sessionId: '../escape', mutating: true }), main);
      const notes = f.pm.createProject({ name: 'Notes', type: 'notes_only' });
      assert.strictEqual(await f.worktrees.resolveRoot({ projectId: notes.id, sessionId: 's-one', mutating: true }), notes.workspaceDir);
      // Concurrent first calls of one session create exactly one worktree.
      const [a, b] = await Promise.all([
        f.worktrees.resolveRoot({ projectId, sessionId: 's-two', mutating: true }),
        f.worktrees.resolveRoot({ projectId, sessionId: 's-two', mutating: true }),
      ]);
      assert.strictEqual(a, b);
      assert.strictEqual(f.store.listWorktrees(projectId).length, 2);
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('two sessions edit the same file in parallel; merge fast-forwards, the conflicting one is aborted and reported', async () => {
    const f = gitProjectsFixture();
    const { projectId, main, src } = await clonedProject(f);
    try {
      const wtA = await f.worktrees.resolveRoot({ projectId, sessionId: 'sess-a', agentId: 'agent-a', mutating: true });
      const wtB = await f.worktrees.resolveRoot({ projectId, sessionId: 'sess-b', agentId: 'agent-b', mutating: true });
      assert.notStrictEqual(wtA, wtB);
      await commitFile(f.runner, wtA, 'shared.txt', 'line 1\nA was here\nline 3\n');
      await commitFile(f.runner, wtB, 'shared.txt', 'line 1\nB was here\nline 3\n');
      // Each worktree sees only its own edit; main is untouched.
      assert.match(readFileSync(join(wtA, 'shared.txt'), 'utf8'), /A was here/);
      assert.match(readFileSync(join(wtB, 'shared.txt'), 'utf8'), /B was here/);
      assert.strictEqual(readFileSync(join(main, 'shared.txt'), 'utf8'), 'line 1\nline 2\nline 3\n');

      const state = await f.service.gitState(projectId);
      assert.strictEqual(state.unmergedSessions, 2);

      const merged = await f.worktrees.finish(projectId, 'sess-a', 'merge');
      assert.strictEqual(merged.ok, true, merged.error);
      assert.strictEqual(merged.mergeKind, 'fast_forward');
      assert.strictEqual(merged.commits, 1);
      assert.match(readFileSync(join(main, 'shared.txt'), 'utf8'), /A was here/);
      assert.ok(!existsSync(wtA), 'merged worktree removed');
      assert.strictEqual(await branchExists(f, main, merged.branch!), false, 'merged branch deleted');
      assert.strictEqual(f.store.getWorktree(projectId, 'sess-a')!.status, 'merged');

      const headBefore = (await f.runner.runOk(['rev-parse', 'HEAD'], { root: main })).stdout.trim();
      const conflict = await f.worktrees.finish(projectId, 'sess-b', 'merge');
      assert.strictEqual(conflict.ok, false);
      assert.match(conflict.error!, /^MERGE_CONFLICT/);
      assert.deepStrictEqual(conflict.conflicts, ['shared.txt']);
      // Aborted: main unchanged and clean, session kept for the owner to decide.
      assert.strictEqual((await f.runner.runOk(['rev-parse', 'HEAD'], { root: main })).stdout.trim(), headBefore);
      assert.strictEqual((await f.runner.runOk(['status', '--porcelain'], { root: main })).stdout, '');
      assert.ok(existsSync(wtB));
      assert.strictEqual(f.store.getWorktree(projectId, 'sess-b')!.status, 'active');

      // Discard removes the worktree and its branch.
      const branchB = f.store.getWorktree(projectId, 'sess-b')!.branch;
      const discarded = await f.worktrees.finish(projectId, 'sess-b', 'discard');
      assert.strictEqual(discarded.ok, true);
      assert.ok(!existsSync(wtB));
      assert.strictEqual(await branchExists(f, main, branchB), false);
      assert.strictEqual(f.store.getWorktree(projectId, 'sess-b')!.status, 'discarded');
      assert.strictEqual((await f.worktrees.finish(projectId, 'sess-b', 'merge')).error?.startsWith('NO_SESSION_WORKTREE'), true);
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('diverged non-conflicting work lands as a merge commit; nothing-to-merge and uncommitted work are handled', async () => {
    const f = gitProjectsFixture();
    const { projectId, main, src } = await clonedProject(f, { 'a.txt': 'a\n', 'b.txt': 'b\n' });
    try {
      const wt1 = await f.worktrees.resolveRoot({ projectId, sessionId: 'one', mutating: true });
      const wt2 = await f.worktrees.resolveRoot({ projectId, sessionId: 'two', mutating: true });
      const wt3 = await f.worktrees.resolveRoot({ projectId, sessionId: 'three', mutating: true });
      await commitFile(f.runner, wt1, 'a.txt', 'a1\n');
      await commitFile(f.runner, wt2, 'b.txt', 'b2\n');
      assert.strictEqual((await f.worktrees.finish(projectId, 'one', 'merge')).mergeKind, 'fast_forward');
      const second = await f.worktrees.finish(projectId, 'two', 'merge');
      assert.strictEqual(second.ok, true, second.error);
      assert.strictEqual(second.mergeKind, 'merge_commit');
      assert.strictEqual(readFileSync(join(main, 'a.txt'), 'utf8'), 'a1\n');
      assert.strictEqual(readFileSync(join(main, 'b.txt'), 'utf8'), 'b2\n');
      const parents = (await f.runner.runOk(['rev-list', '--parents', '-n', '1', 'HEAD'], { root: main })).stdout.trim().split(' ');
      assert.strictEqual(parents.length, 3, 'merge commit has two parents');

      writeFileSync(join(wt3, 'new.txt'), 'uncommitted\n');
      const blocked = await f.worktrees.finish(projectId, 'three', 'merge');
      assert.strictEqual(blocked.ok, false);
      assert.match(blocked.error!, /^SESSION_UNCOMMITTED_CHANGES/);
      assert.deepStrictEqual(blocked.files, ['new.txt']);
      rmSync(join(wt3, 'new.txt'));
      const nothing = await f.worktrees.finish(projectId, 'three', 'merge');
      assert.strictEqual(nothing.ok, true);
      assert.strictEqual(nothing.mergeKind, 'nothing_to_merge');
      assert.ok(!existsSync(wt3));

      for (const action of ['push', 'pr'] as const) {
        const r = await f.worktrees.finish(projectId, 'three', action);
        assert.strictEqual(r.ok, false);
        // push/pr publish through GitProjectsService (remote + GitHub), not the manager.
        assert.match(r.error!, /^USE_PROJECT_SERVICE/);
      }
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('caps live worktrees per project, reclaiming empty ones first', async () => {
    const f = gitProjectsFixture({ worktrees: { maxLive: 2 } });
    const { projectId, src } = await clonedProject(f);
    try {
      const w1 = await f.worktrees.resolveRoot({ projectId, sessionId: 'c1', mutating: true });
      const w2 = await f.worktrees.resolveRoot({ projectId, sessionId: 'c2', mutating: true });
      // Both empty: a third reclaims the least recently used empty one.
      await f.worktrees.resolveRoot({ projectId, sessionId: 'c3', mutating: true });
      assert.strictEqual(f.store.listWorktrees(projectId, ['active']).length, 2);
      assert.ok(!existsSync(w1) || !existsSync(w2));
      // Give both live sessions work: the next one is refused.
      for (const r of f.store.listWorktrees(projectId, ['active'])) await commitFile(f.runner, r.path, 'shared.txt', `work of ${r.sessionId}\n`);
      await assert.rejects(
        f.worktrees.resolveRoot({ projectId, sessionId: 'c4', mutating: true }),
        (e: unknown) => e instanceof WorktreeError && e.code === 'WORKTREE_CAP_REACHED',
      );
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('resume reattaches a pruned worktree from its kept branch; idle cleanup parks, removes or keeps', async () => {
    let now = Date.now();
    const f = gitProjectsFixture({ worktrees: { now: () => now } });
    const { projectId, main, src } = await clonedProject(f);
    try {
      const wt = await f.worktrees.resolveRoot({ projectId, sessionId: 'resume-me', mutating: true });
      await commitFile(f.runner, wt, 'shared.txt', 'committed work\n');
      // The directory disappears (e.g. pruned by the OS or a crash).
      rmSync(wt, { recursive: true, force: true });
      const report = await f.worktrees.cleanup(projectId);
      assert.deepStrictEqual(report.parked, ['resume-me']);
      assert.strictEqual(f.store.getWorktree(projectId, 'resume-me')!.status, 'parked');
      // Resume (even a read) recreates it from the kept branch with the work intact.
      const again = await f.worktrees.resolveRoot({ projectId, sessionId: 'resume-me', mutating: false });
      assert.strictEqual(again, wt);
      assert.strictEqual(readFileSync(join(again, 'shared.txt'), 'utf8'), 'committed work\n');
      assert.strictEqual(f.store.getWorktree(projectId, 'resume-me')!.status, 'active');

      const empty = await f.worktrees.resolveRoot({ projectId, sessionId: 'empty', mutating: true });
      const dirty = await f.worktrees.resolveRoot({ projectId, sessionId: 'dirty', mutating: true });
      writeFileSync(join(dirty, 'wip.txt'), 'not committed\n');
      const emptyBranch = f.store.getWorktree(projectId, 'empty')!.branch;

      now += 8 * 24 * 60 * 60 * 1000;
      const idle = await f.worktrees.cleanup(projectId);
      assert.deepStrictEqual(idle.parked, ['resume-me']);
      assert.deepStrictEqual(idle.removed, ['empty']);
      assert.deepStrictEqual(idle.keptDirty, ['dirty']);
      assert.ok(!existsSync(wt), 'idle committed worktree dir removed');
      assert.strictEqual(await branchExists(f, main, f.store.getWorktree(projectId, 'resume-me')!.branch), true, 'branch kept');
      assert.ok(!existsSync(empty));
      assert.strictEqual(await branchExists(f, main, emptyBranch), false);
      assert.ok(existsSync(join(dirty, 'wip.txt')), 'uncommitted work never deleted');

      // Parked sessions still count as unmerged work on the project card.
      const state = await f.service.gitState(projectId);
      const parked = state.sessions.find((s) => s.sessionId === 'resume-me')!;
      assert.strictEqual(parked.status, 'parked');
      assert.strictEqual(parked.live, false);
      assert.strictEqual(parked.ahead, 1);
      assert.strictEqual(state.unmergedSessions, 2);
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('a repository without commits has nothing to branch from: sessions use the main checkout', async () => {
    const f = gitProjectsFixture();
    try {
      const project = await f.pm.createProjectWithRepository({ name: 'Empty', type: 'git_repo' });
      assert.strictEqual(await f.worktrees.resolveRoot({ projectId: project.id, sessionId: 'x', mutating: true }), project.workspaceDir);
      assert.strictEqual(f.store.getWorktree(project.id, 'x'), null);
    } finally {
      f.cleanup();
    }
  });
});

describe('tool root wiring (setupGitProjects + GitTool)', () => {
  it('git tools of a chat session read the main checkout until the first mutating call, then work in its worktree', async () => {
    const { setupGitProjects: setup } = await import('../../src/git/projects-setup.ts');
    const { GitTool: Tool } = await import('../../src/tools/git/index.ts');
    const f = gitProjectsFixture();
    const { projectId, main, src } = await clonedProject(f);
    try {
      const wiring = setup({
        runner: f.runner,
        projects: f.pm,
        config: { getConfig: () => null },
        accessToken: async () => undefined,
        activeProjectId: () => projectId,
        log: () => {},
      });
      f.pm.openProjectDb(projectId).run(
        'INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?)',
        'chat-42', projectId, 'agent-writer', 'Tidy docs', Date.now(), Date.now(),
      );
      const tool = new Tool({ workspaceDir: () => main, runner: f.runner });
      const ctxFor = async (mutating: boolean) => ({
        workspaceDir: await wiring.toolRoot({ sessionId: 'chat-42', agentId: 'agent-writer', fallbackProjectId: 'other', mutating }),
      });
      const status = await tool.status('', await ctxFor(false));
      assert.strictEqual(status.branch, 'main');
      writeFileSync(join(main, 'ignored-by-session.txt'), 'x');
      rmSync(join(main, 'ignored-by-session.txt'));

      const addCtx = await ctxFor(true);
      assert.strictEqual(addCtx.workspaceDir, join(f.workspacesRoot, projectId, 'sessions', 'chat-42'));
      writeFileSync(join(addCtx.workspaceDir, 'doc.md'), 'tidy\n');
      await tool.add('doc.md', '', addCtx);
      await tool.commit({ message: 'Tidy docs' }, { ...(await ctxFor(true)), agentName: 'Writer' });
      const sessionStatus = await tool.status('', await ctxFor(false));
      assert.strictEqual(sessionStatus.branch, 'pa/writer/chat42-tidy-docs');
      assert.ok(!existsSync(join(main, 'doc.md')), 'main checkout untouched until merge');
      assert.strictEqual(wiring.service.projectOfSession('chat-42'), projectId);
      assert.strictEqual(wiring.accountRefForPath(addCtx.workspaceDir), undefined);
      f.store.upsertMeta(projectId, { accountRef: 'git:github.com' });
      assert.strictEqual(wiring.accountRefForPath(join(addCtx.workspaceDir, 'sub')), 'git:github.com');
      assert.strictEqual(wiring.accountRefForPath('/elsewhere'), undefined);

      const finish = await wiring.service.handle('git.session.finish', { sessionId: 'chat-42', action: 'merge' });
      assert.strictEqual(finish.payload.ok, true, String(finish.payload.error));
      assert.strictEqual(readFileSync(join(main, 'doc.md'), 'utf8'), 'tidy\n');
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('clear finished and idle: previews, removes empty branches, parks idle ones, keeps dirty and busy', async () => {
    let now = Date.now();
    const f = gitProjectsFixture({ worktrees: { now: () => now } });
    const { projectId, main, src } = await clonedProject(f);
    try {
      const empty = await f.worktrees.resolveRoot({ projectId, sessionId: 'empty', mutating: true });
      const busyEmpty = await f.worktrees.resolveRoot({ projectId, sessionId: 'busy-empty', mutating: true });
      const idle = await f.worktrees.resolveRoot({ projectId, sessionId: 'idle', mutating: true });
      await commitFile(f.runner, idle, 'idle.txt', 'kept on the branch\n');
      const dirty = await f.worktrees.resolveRoot({ projectId, sessionId: 'dirty', mutating: true });
      writeFileSync(join(dirty, 'wip.txt'), 'not committed\n');
      now += 8 * 24 * 60 * 60 * 1000;
      const recent = await f.worktrees.resolveRoot({ projectId, sessionId: 'recent', mutating: true });
      await commitFile(f.runner, recent, 'recent.txt', 'fresh work\n');
      writeFileSync(join(recent, 'more.txt'), 'uncommitted\n');

      // What the Branches tab shows per chat.
      const work = Object.fromEntries((await f.worktrees.sessionsWithWork(projectId)).map((w) => [w.sessionId, w]));
      assert.strictEqual(work.empty.filesChanged, 0);
      assert.strictEqual(work.idle.filesChanged, 1);
      assert.strictEqual(work.recent.filesChanged, 2);
      assert.strictEqual(work.recent.dirty, 1);
      assert.ok(work.idle.sizeBytes > 0);
      assert.strictEqual(f.worktrees.maxLiveWorktrees, 5);

      const isBusy = (id: string) => id === 'busy-empty';
      const idleBranch = f.store.getWorktree(projectId, 'idle')!.branch;
      const emptyBranch = f.store.getWorktree(projectId, 'empty')!.branch;
      const plan = await f.worktrees.clearFinished(projectId, { apply: false, isBusy });
      assert.deepStrictEqual(plan, { removed: [{ sessionId: 'empty', branch: emptyBranch }], parked: [{ sessionId: 'idle', branch: idleBranch }] });
      // A preview changes nothing.
      assert.ok(existsSync(empty) && existsSync(idle));
      assert.ok(await branchExists(f, main, emptyBranch));

      const done = await f.worktrees.clearFinished(projectId, { apply: true, isBusy });
      assert.deepStrictEqual(done, plan);
      assert.ok(!existsSync(empty));
      assert.ok(!(await branchExists(f, main, emptyBranch)));
      assert.strictEqual(f.store.getWorktree(projectId, 'empty')!.status, 'discarded');
      assert.ok(!existsSync(idle));
      assert.ok(await branchExists(f, main, idleBranch));
      assert.strictEqual(f.store.getWorktree(projectId, 'idle')!.status, 'parked');
      const parked = (await f.worktrees.sessionsWithWork(projectId)).find((w) => w.sessionId === 'idle')!;
      assert.deepStrictEqual([parked.live, parked.ahead, parked.filesChanged, parked.sizeBytes], [false, 1, 1, 0]);
      // Uncommitted work, a chat with a running turn and recent work are left alone.
      assert.ok(existsSync(dirty) && existsSync(busyEmpty) && existsSync(recent));
      assert.strictEqual(readFileSync(join(dirty, 'wip.txt'), 'utf8'), 'not committed\n');
      // Nothing left to clear.
      assert.deepStrictEqual(await f.worktrees.clearFinished(projectId, { apply: true, isBusy }), { removed: [], parked: [] });
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });
});
