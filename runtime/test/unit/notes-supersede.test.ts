import test from 'node:test';
import assert from 'node:assert';
import { NotesManager } from '../../src/memory/index.ts';
import { MockEmbeddingProvider } from '../../src/memory/embeddings.ts';
import { createTempDb } from '../helpers/test-utils.ts';

test('NotesManager: supersede marks old note and new note is live', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, 'proj-notes');
    const original = mgr.createNote({
      title: 'Original Note',
      body: 'Original body content',
      tags: ['draft'],
    });
    assert.equal(original.supersededBy, null);

    const successor = mgr.supersedeNote(original.id, { title: 'Updated Note' });
    assert.notEqual(successor.id, original.id);
    assert.equal(successor.title, 'Updated Note');
    assert.equal(successor.supersededBy, null);

    const oldAfter = mgr.getNote(original.id);
    assert.equal(oldAfter!.supersededBy, successor.id);
  } finally {
    cleanup();
  }
});

test('NotesManager: supersedeNote throws for unknown id', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, 'proj-notes');
    assert.throws(() => mgr.supersedeNote('no-such-note', {}), /Note not found/);
  } finally {
    cleanup();
  }
});

test('NotesManager: superseded note excluded from searchNotes (FTS)', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, 'proj-notes');
    mgr.createNote({ title: 'Alpha note', body: 'searchable alpha content', tags: ['a'] });
    const beta = mgr.createNote({ title: 'Beta note', body: 'searchable beta content', tags: ['b'] });

    mgr.supersedeNote(beta.id, { title: 'Beta note v2', body: 'updated beta content' });

    const results = mgr.searchNotes('Beta');
    assert.equal(results.length, 1);
    assert.equal(results[0].title, 'Beta note v2');
    assert.ok(!results.some((n) => n.id === beta.id));
  } finally {
    cleanup();
  }
});

test('NotesManager: superseded note excluded from semanticSearch', async () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const embedding = new MockEmbeddingProvider(8);
    const mgr = new NotesManager(db, 'proj-notes', embedding);
    mgr.createNote({ title: 'Gamma note', body: 'gamma searchable content', tags: ['g'] });
    const delta = mgr.createNote({ title: 'Delta note', body: 'delta searchable content', tags: ['d'] });

    await mgr.supersedeNote(delta.id, { title: 'Delta note v2', body: 'updated delta content' });
    await mgr.indexNote(delta.id, 'delta searchable content');

    const results = await mgr.semanticSearch('delta');
    assert.ok(results.length >= 1);
    assert.ok(!results.some((n) => n.id === delta.id), 'superseded note must not appear');
    assert.ok(results.some((n) => n.title === 'Delta note v2'), 'successor must appear');
  } finally {
    cleanup();
  }
});

test('NotesManager: superseded note excluded from hybridSearch', async () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const embedding = new MockEmbeddingProvider(8);
    const mgr = new NotesManager(db, 'proj-notes', embedding);
    mgr.createNote({ title: 'Epsilon note', body: 'epsilon content', tags: ['e'] });
    const zeta = mgr.createNote({ title: 'Zeta note', body: 'zeta content', tags: ['z'] });

    await mgr.supersedeNote(zeta.id, { title: 'Zeta note v2', body: 'updated zeta content' });

    const results = await mgr.hybridSearch('Zeta');
    assert.ok(results.length >= 1);
    assert.ok(!results.some((n) => n.id === zeta.id), 'superseded note must not appear');
    assert.ok(results.some((n) => n.title === 'Zeta note v2'), 'successor must appear');
  } finally {
    cleanup();
  }
});

test('NotesManager: listNotes includeSuperseded returns superseded notes', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new NotesManager(db, 'proj-notes');
    const original = mgr.createNote({ title: 'Orig', body: 'orig body', tags: ['x'] });
    mgr.supersedeNote(original.id, { title: 'New', body: 'new body' });

    const active = mgr.listNotes();
    assert.equal(active.length, 1);
    assert.equal(active[0].title, 'New');

    const all = mgr.listNotes({ includeSuperseded: true });
    assert.equal(all.length, 2);
    assert.ok(all.some((n) => n.id === original.id && n.supersededBy !== null));
    assert.ok(all.some((n) => n.id !== original.id && n.supersededBy === null));
  } finally {
    cleanup();
  }
});
