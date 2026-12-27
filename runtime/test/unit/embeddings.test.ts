import test from 'node:test';
import assert from 'node:assert';
import { NotesManager } from '../../src/memory/index.ts';
import {
  type EmbeddingProvider,
  MockEmbeddingProvider,
  cosineSimilarity,
} from '../../src/memory/embeddings.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const PROJECT = 'proj-embed';

async function makeManager(provider?: EmbeddingProvider) {
  const { db, cleanup } = createTempDb('project');
  const mgr = new NotesManager(db, PROJECT, provider);
  return { mgr, db, cleanup };
}

test('embeddings: cosine similarity identical = 1.0', () => {
  const v = [0.5, -0.2, 1.0];
  assert.ok(Math.abs(cosineSimilarity(v, v) - 1) < 1e-9);
});

test('embeddings: cosine similarity orthogonal = 0.0', () => {
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
});

test('embeddings: cosine similarity opposite = -1.0', () => {
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
});

test('embeddings: cosine similarity throws on dimension mismatch', () => {
  assert.throws(() => cosineSimilarity([1, 0], [1, 0, 0]), /EMBEDDING_DIM_MISMATCH/);
});

test('embeddings: MockEmbeddingProvider single generation', async () => {
  const provider = new MockEmbeddingProvider(8);
  const a = await provider.embed('deploy production server');
  const b = await provider.embed('deploy production server');
  assert.equal(a.length, 8);
  assert.deepEqual(a, b); // deterministic
  const mag = Math.sqrt(a.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(mag - 1) < 1e-6); // unit length
});

test('embeddings: MockEmbeddingProvider batch matches single', async () => {
  const provider = new MockEmbeddingProvider(8);
  const texts = ['deploy production server', 'weekly sprint review', 'rollback plan'];
  const batch = await provider.embedBatch(texts);
  assert.equal(batch.length, 3);
  for (let i = 0; i < texts.length; i++) {
    const single = await provider.embed(texts[i]);
    assert.deepEqual(batch[i], single);
  }
});

test('embeddings: semantic search returns notes ranked by similarity', async () => {
  const provider = new MockEmbeddingProvider(16);
  const { mgr, cleanup } = await makeManager(provider);
  try {
    const n1 = mgr.createNote({ title: 'Deploy', body: 'deploy production server at 09:00' });
    const n2 = mgr.createNote({ title: 'Review', body: 'weekly sprint review notes' });
    const n3 = mgr.createNote({ title: 'Rollback', body: 'how to rollback a deploy' });

    await mgr.indexNote(n1.id, `${n1.title} ${n1.body}`);
    await mgr.indexNote(n2.id, `${n2.title} ${n2.body}`);
    await mgr.indexNote(n3.id, `${n3.title} ${n3.body}`);

    const results = await mgr.semanticSearch('deploy production', { limit: 5 });
    assert.ok(results.length >= 2);
    assert.equal(results[0].id, n1.id); // most similar to query
    assert.ok(results.some((n) => n.id === n3.id)); // n3 shares "deploy"
  } finally {
    cleanup();
  }
});

test('embeddings: semantic search top-K limit', async () => {
  const provider = new MockEmbeddingProvider(16);
  const { mgr, cleanup } = await makeManager(provider);
  try {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const n = mgr.createNote({ title: `Note ${i}`, body: `deploy production server ${i}` });
      await mgr.indexNote(n.id, `deploy production server ${i}`);
      ids.push(n.id);
    }
    const results = await mgr.semanticSearch('deploy production', { limit: 2 });
    assert.equal(results.length, 2);
    assert.ok(ids.includes(results[0].id));
    assert.ok(ids.includes(results[1].id));
  } finally {
    cleanup();
  }
});

test('embeddings: semantic search falls back to FTS5 when provider omitted', async () => {
  const { mgr, cleanup } = await makeManager();
  try {
    mgr.createNote({ title: 'Deploy checklist', body: 'deploy to production' });
    mgr.createNote({ title: 'Weekly review', body: 'review sprint notes' });

    const results = await mgr.semanticSearch('deploy');
    assert.equal(results.length, 1);
    assert.equal(results[0].title, 'Deploy checklist');
  } finally {
    cleanup();
  }
});

test('embeddings: semantic search excludes superseded notes', async () => {
  const provider = new MockEmbeddingProvider(16);
  const { mgr, cleanup } = await makeManager(provider);
  try {
    const original = mgr.createNote({ title: 'Old secrets', body: 'secret deploy plan' });
    await mgr.indexNote(original.id, 'secret deploy plan');
    const replacement = mgr.supersedeNote(original.id, { title: 'New secrets', body: 'secret deploy plan v2' });
    await mgr.indexNote(replacement.id, 'secret deploy plan v2');

    const results = await mgr.semanticSearch('secret deploy plan');
    assert.equal(results.length, 1);
    assert.equal(results[0].id, replacement.id);
    assert.equal(results[0].supersededBy, null);
  } finally {
    cleanup();
  }
});

test('embeddings: hybrid search blends BM25 and vector similarity', async () => {
  const provider = new MockEmbeddingProvider(16);
  const { mgr, cleanup } = await makeManager(provider);
  try {
    const n1 = mgr.createNote({ title: 'Deploy', body: 'deploy production server' });
    const n2 = mgr.createNote({ title: 'Review', body: 'weekly sprint review' });
    await mgr.indexNote(n1.id, 'deploy production server');
    await mgr.indexNote(n2.id, 'weekly sprint review');

    const results = await mgr.hybridSearch('deploy production', { limit: 5 });
    assert.ok(results.length >= 1);
    assert.equal(results[0].id, n1.id);
  } finally {
    cleanup();
  }
});
