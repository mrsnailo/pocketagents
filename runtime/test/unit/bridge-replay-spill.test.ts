import test from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestBridge, createTempDb, waitForFrame } from '../helpers/test-utils.ts';
import { NotesManager } from '../../src/memory/index.ts';

const BIG_BODY = 'x'.repeat(40_000);

test('oversized replay payloads spill to disk and replay intact', async () => {
  const spillDir = mkdtempSync(join(tmpdir(), 'pa-spill-'));
  const { db, cleanup } = createTempDb('project');
  try {
    const notesManager = new NotesManager(db, 'proj-1');
    const ctx = await createTestBridge({ token: 'spill', notesManager, spillDir });

    try {
      const first = await ctx.connect();
      first.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
      const ready = await waitForFrame(first, (e) => e.type === 'ready');

      // A >32 KB outbound frame must not be retained in the heap.
      const upserted = waitForFrame(first, (e) => e.type === 'notes.upserted');
      first.send(
        JSON.stringify({
          v: 1,
          id: 'u1',
          type: 'notes.upsert',
          ts: Date.now(),
          payload: { title: 'big note', body: BIG_BODY },
        }),
      );
      await upserted;

      assert.equal(ctx.bridge.spilledPayloadCount, 1, 'large payload is spilled');
      assert.equal(readdirSync(spillDir).length, 1, 'spill file exists on disk');

      // A resuming client gets the frame back with the payload streamed from disk.
      const second = await ctx.connect();
      const replayed = waitForFrame(
        second,
        (e) => e.type === 'notes.upserted' && e.payload?.body?.length === BIG_BODY.length,
      );
      second.send(
        JSON.stringify({
          v: 1,
          id: 'h2',
          type: 'hello',
          ts: Date.now(),
          payload: { resumeFromSeq: ready.payload.serverSeq },
        }),
      );
      const frame = await replayed;
      assert.equal(frame.payload.body.length, BIG_BODY.length);
    } finally {
      ctx.stop();
    }

    assert.equal(readdirSync(spillDir).length, 0, 'spilled payloads are cleaned up on stop');
  } finally {
    cleanup();
    rmSync(spillDir, { recursive: true, force: true });
  }
});
