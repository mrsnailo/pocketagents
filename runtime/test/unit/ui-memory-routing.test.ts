import test from 'node:test';
import assert from 'node:assert/strict';
import type { WebSocket } from 'ws';
import type { Envelope } from '../../../shared/types/frames.js';
import { Bridge } from '../../src/bridge/index.ts';
import { ProjectManager } from '../../src/projects/manager.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

// Exercise dispatch without a listener: every provider and transport is local.
test('memory requests retain explicit project ownership across an active-project change', async () => {
  const fixture = createTempDb('global');
  const previousDir = process.env.DATA_DIR;
  process.env.DATA_DIR = fixture.dir;
  const projects = new ProjectManager(fixture.db);
  try {
    const a = projects.createProject({ name: 'A', type: 'notes_only', workspaceDir: fixture.dir });
    const b = projects.createProject({ name: 'B', type: 'notes_only', workspaceDir: fixture.dir });
    const notesA = new NotesManager(projects.openProjectDb(a.id), a.id);
    const notesB = new NotesManager(projects.openProjectDb(b.id), b.id);
    const bridge = new Bridge({ host: '127.0.0.1', port: 0, token: 'fixture', projectManager: projects,
      projectId: b.id, projectDb: projects.openProjectDb(b.id), notesManager: notesB });
    const frames: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const socket = { send: (data: string) => frames.push(JSON.parse(data)) } as unknown as WebSocket;
    const dispatch = bridge as unknown as { handleMessage(ws: WebSocket, msg: Envelope): Promise<void> };
    const send = (type: string, payload: Record<string, unknown>) => dispatch.handleMessage(socket,
      { v: 1, id: 'fixture', ts: Date.now(), type, payload } as Envelope);

    await send('notes.upsert', { projectId: a.id, id: 'owned-a', title: 'Alpha', body: 'Alpha body' });
    assert.equal(notesA.getNote('owned-a')?.projectId, a.id);
    assert.equal(notesB.getNote('owned-a'), undefined);
    await send('notes.search', { projectId: a.id, query: 'Alpha', clientSeq: 7 });
    const response = frames.at(-1)!;
    assert.equal(response.type, 'notes.results');
    assert.equal(response.payload.projectId, a.id);
    assert.equal(response.payload.clientSeq, 7);
    await send('notes.delete', { projectId: b.id, id: 'owned-a' });
    assert.ok(notesA.getNote('owned-a'));
    await send('notes.delete', { projectId: a.id, id: 'owned-a' });
    assert.equal(notesA.getNote('owned-a'), undefined);
    await assert.rejects(send('notes.upsert', { projectId: 'unknown', title: 'Wrong', body: 'body' }), /PROJECT_NOT_FOUND/);
  } finally {
    projects.close();
    if (previousDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previousDir;
    fixture.cleanup();
  }
});

test('approval snapshot preserves risk and payload without treating task ID as agent identity', async () => {
  const manager = new ApprovalManager();
  manager.request({ approvalId: 'legacy', taskId: 'task-legacy', kind: 'del', payload: { description: 'Remove draft' } });
  const bridge = new Bridge({ host: '127.0.0.1', port: 0, token: 'fixture', approvalManager: manager });
  let result: { approvals: Array<{ agentId?: string; kind: string; payload: { description: string } }> } | undefined;
  const socket = { send: (data: string) => { result = JSON.parse(data).payload; } } as unknown as WebSocket;
  await (bridge as unknown as { handleMessage(ws: WebSocket, msg: Envelope): Promise<void> }).handleMessage(socket,
    { v: 1, id: 'fixture', ts: Date.now(), type: 'approvals.list', payload: {} } as Envelope);
  assert.equal(result?.approvals[0].agentId, undefined);
  assert.equal(result?.approvals[0].kind, 'del');
  assert.equal(result?.approvals[0].payload.description, 'Remove draft');
});
