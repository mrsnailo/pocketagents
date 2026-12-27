import test from 'node:test';
import assert from 'node:assert';
import { NotesManager, type NoteSource } from '../../src/memory/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const PROJECT = 'proj-1';
const AGENT: NoteSource = 'agent';

function insertNoteRaw(
  db: ReturnType<typeof createTempDb>['db'],
  opts: {
    id: string;
    title: string;
    body: string;
    tags?: string;
    source?: string;
    supersededBy?: string | null;
    updatedAt?: number;
    createdAt?: number;
  },
) {
  db.run(
    `INSERT INTO notes (id, project_id, title, body, tags, source, superseded_by, valid_until, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    opts.id,
    PROJECT,
    opts.title,
    opts.body,
    opts.tags ?? '[]',
    opts.source ?? 'agent',
    opts.supersededBy ?? null,
    opts.createdAt ?? Date.now(),
    opts.updatedAt ?? Date.now(),
  );
}

test('NotesManager: create + get + list round-trip', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    const created = mgr.createNote({
      title: 'Deploy checklist',
      body: 'Deploy to production at 09:00',
      tags: ['deploy', 'prod'],
      source: AGENT,
    });

    assert.ok(created.id);
    assert.equal(created.projectId, PROJECT);
    assert.equal(created.title, 'Deploy checklist');
    assert.equal(created.body, 'Deploy to production at 09:00');
    assert.deepEqual(created.tags, ['deploy', 'prod']);
    assert.equal(created.source, 'agent');
    assert.equal(created.supersededBy, null);
    assert.ok(created.createdAt > 0);
    assert.ok(created.updatedAt > 0);

    const got = mgr.getNote(created.id);
    assert.ok(got);
    assert.equal(got!.title, 'Deploy checklist');
    assert.equal(got!.source, 'agent');

    const list = mgr.listNotes();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, created.id);
  } finally {
    cleanup();
  }
});

test('NotesManager: listNotes excludes superseded notes by default', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    const original = mgr.createNote({
      title: 'Old draft',
      body: 'superseded content',
      tags: ['draft'],
    });
    const replacement = mgr.supersedeNote(original.id, {
      title: 'New draft',
      body: 'replacement content',
      tags: ['draft'],
    });

    const active = mgr.listNotes();
    assert.equal(active.length, 1);
    assert.equal(active[0].id, replacement.id);
    assert.equal(active[0].title, 'New draft');

    const all = mgr.listNotes({ includeSuperseded: true });
    assert.equal(all.length, 2);
    assert.ok(all.find((n) => n.id === original.id));
    assert.ok(all.find((n) => n.id === replacement.id));
  } finally {
    cleanup();
  }
});

test('NotesManager: supersede links old to new atomically in one transaction', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    const original = mgr.createNote({
      title: 'Original',
      body: 'original body',
      tags: ['a'],
      validUntil: Date.now() + 86400000,
    });

    const updated = mgr.supersedeNote(original.id, {
      title: 'Updated',
      body: 'updated body',
      tags: ['a', 'b'],
    });

    // old note now points to new note id
    const oldAfter = mgr.getNote(original.id);
    assert.ok(oldAfter);
    assert.equal(oldAfter!.supersededBy, updated.id);

    // new note is standalone
    const newAfter = mgr.getNote(updated.id);
    assert.ok(newAfter);
    assert.equal(newAfter!.supersededBy, null);
    assert.equal(newAfter!.title, 'Updated');
    assert.equal(newAfter!.body, 'updated body');
    assert.deepEqual(newAfter!.tags, ['a', 'b']);
    assert.equal(newAfter!.validUntil, original.validUntil);
    assert.ok(newAfter!.updatedAt >= original.updatedAt);

    // FTS index still contains both rows (external content triggers)
    const ftsCount = db.query<{ n: number }>('SELECT COUNT(*) AS n FROM notes_fts');
    assert.equal(ftsCount[0].n, 2);
  } finally {
    cleanup();
  }
});

test('NotesManager: supersede throws for unknown id and leaves nothing written', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    assert.throws(() => mgr.supersedeNote('no-such-id', { title: 'x' }), /Note not found/);
    assert.equal(mgr.listNotes().length, 0);
  } finally {
    cleanup();
  }
});

test('NotesManager: deleteNote removes the row', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    const created = mgr.createNote({ title: 'Temp', body: 'gone soon' });
    assert.equal(mgr.deleteNote(created.id), true);
    assert.equal(mgr.getNote(created.id), undefined);
    assert.equal(mgr.deleteNote(created.id), false);
  } finally {
    cleanup();
  }
});

test('NotesManager: tag filtering', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    mgr.createNote({ title: 'Deploy note', body: 'deploy', tags: ['deploy', 'urgent'] });
    mgr.createNote({ title: 'Review note', body: 'review', tags: ['review'] });
    mgr.createNote({ title: 'Deploy review', body: 'deploy and review', tags: ['deploy', 'review'] });

    const deployed = mgr.listNotes({ tag: 'deploy' });
    assert.equal(deployed.length, 2);
    assert.deepEqual(deployed.map((n) => n.title).sort(), ['Deploy note', 'Deploy review']);

    const reviewed = mgr.listNotes({ tag: 'review' });
    assert.equal(reviewed.length, 2);
    assert.deepEqual(reviewed.map((n) => n.title).sort(), ['Deploy review', 'Review note']);

    const none = mgr.listNotes({ tag: 'nonexistent' });
    assert.equal(none.length, 0);
  } finally {
    cleanup();
  }
});

test('NotesManager: source filtering', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    mgr.createNote({ title: 'Agent note', body: 'agent content', source: 'agent' });
    mgr.createNote({ title: 'User note', body: 'user content', source: 'user' });
    mgr.createNote({ title: 'Summary note', body: 'summary content', source: 'summary' });

    assert.equal(mgr.listNotes({ source: 'agent' }).length, 1);
    assert.equal(mgr.listNotes({ source: 'user' }).length, 1);
    assert.equal(mgr.listNotes({ source: 'summary' }).length, 1);
    assert.equal(mgr.listNotes({}).length, 3);
  } finally {
    cleanup();
  }
});

test('NotesManager: listNotes ordered by updated_at DESC', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    const now = Date.now();
    insertNoteRaw(db, { id: 'n-older', title: 'First', body: 'a', updatedAt: now - 1000 });
    insertNoteRaw(db, { id: 'n-newer', title: 'Second', body: 'b', updatedAt: now });

    const list = mgr.listNotes();
    assert.equal(list.length, 2);
    assert.equal(list[0].id, 'n-newer');
    assert.equal(list[1].id, 'n-older');
  } finally {
    cleanup();
  }
});

test('NotesManager: FTS5 exact match returns ranked results', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    mgr.createNote({ title: 'Deploy checklist', body: 'Deploy to production at 09:00' });
    mgr.createNote({ title: 'Weekly review', body: 'Review the sprint notes' });
    mgr.createNote({ title: 'Deploy rollback', body: 'How to rollback a deploy' });

    const results = mgr.searchNotes('deploy');
    assert.ok(results.length >= 2);
    assert.ok(results.some((n) => n.title === 'Deploy checklist'));
    assert.ok(results.some((n) => n.title === 'Deploy rollback'));
    // no superseded leakage
    assert.ok(!results.some((n) => n.supersededBy !== null));
  } finally {
    cleanup();
  }
});

test('NotesManager: FTS5 prefix match', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    mgr.createNote({ title: 'Deployment plan', body: 'plan the deployment' });
    mgr.createNote({ title: 'Deprecate legacy', body: 'old system' });

    const results = mgr.searchNotes('deplo*');
    assert.ok(results.length >= 1);
    assert.ok(results.some((n) => n.title === 'Deployment plan'));
  } finally {
    cleanup();
  }
});

test('NotesManager: FTS5 multi-word match', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    mgr.createNote({ title: 'Alpha beta gamma', body: 'unrelated' });
    mgr.createNote({ title: 'Alpha delta', body: 'unrelated' });

    const results = mgr.searchNotes('alpha gamma');
    assert.equal(results.length, 1);
    assert.equal(results[0].title, 'Alpha beta gamma');
  } finally {
    cleanup();
  }
});

test('NotesManager: BM25 ranking puts best match first', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    mgr.createNote({ title: 'Deploy deploy deploy', body: 'repeat' });
    mgr.createNote({ title: 'Deploy once', body: 'single deploy mention' });

    const results = mgr.searchNotes('deploy');
    assert.ok(results.length >= 2);
    assert.equal(results[0].title, 'Deploy deploy deploy');
  } finally {
    cleanup();
  }
});

test('NotesManager: FTS5 search excludes superseded notes', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    const original = mgr.createNote({ title: 'Old secrets', body: 'secret deploy plan' });
    mgr.supersedeNote(original.id, { title: 'New secrets', body: 'secret deploy plan v2' });

    const results = mgr.searchNotes('deploy');
    assert.equal(results.length, 1);
    assert.equal(results[0].title, 'New secrets');
    assert.equal(results[0].supersededBy, null);
  } finally {
    cleanup();
  }
});

test('NotesManager: malformed search query falls back to LIKE safely', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    mgr.createNote({ title: 'Normal note', body: 'regular content weird stuff' });
    mgr.createNote({ title: 'Weird (query', body: 'parens content' });

    // special chars interspersed with real terms still match (no throw)
    const results = mgr.searchNotes('regular : content (weird');
    assert.ok(results.some((n) => n.title === 'Normal note'));

    // purely garbage query returns without throwing
    const garbage = mgr.searchNotes('(((( )))) :::::');
    assert.ok(Array.isArray(garbage));
    assert.equal(garbage.length, 0);

    // unclosed quote style input does not throw and falls back to substring LIKE
    const fallback = mgr.searchNotes('unterminated " quote');
    assert.ok(Array.isArray(fallback));
  } finally {
    cleanup();
  }
});

test('NotesManager: createNote validates title and body', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, PROJECT);
    assert.throws(() => mgr.createNote({ title: '', body: 'x' }), /NOTE_INVALID_TITLE/);
    assert.throws(() => mgr.createNote({ title: 'x', body: '' }), /NOTE_INVALID_BODY/);
    assert.throws(
      () => mgr.createNote({ title: 'x', body: 'y', source: 'bogus' as NoteSource }),
      /NOTE_INVALID_SOURCE/,
    );
  } finally {
    cleanup();
  }
});
