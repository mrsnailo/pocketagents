import test from 'node:test';
import assert from 'node:assert';
import { createTempDb } from '../helpers/test-utils.ts';

test('Db migrations run', () => {
  const { db, cleanup } = createTempDb();
  try {
    const tables = db.query("SELECT name FROM sqlite_master WHERE type='table'").map((r: any) => r.name);
    assert.ok(tables.includes('projects'));
    assert.ok(tables.includes('usage'));
  } finally {
    cleanup();
  }
});

test('prepared statements are cached across query/run calls', () => {
  const { db, cleanup } = createTempDb();
  try {
    const sql = 'SELECT name FROM projects WHERE id = ?';
    const first = db.prepareStatement(sql);
    const second = db.prepareStatement(sql);
    assert.equal(first, second, 'same SQL must reuse the compiled statement');

    const before = db.preparedStatementCount;
    for (let i = 0; i < 50; i++) {
      db.run('INSERT INTO projects (id,name,created_at) VALUES (?,?,?)', `p${i}`, 'proj', Date.now());
      db.query(sql, `p${i}`);
    }
    // Only the INSERT is new; the SELECT and the insert itself are reused 50x.
    assert.equal(db.preparedStatementCount, before + 1, 'new SQL is compiled once, not per call');
  } finally {
    cleanup();
  }
});

test('transaction commits as a unit and rolls back on error', () => {
  const { db, cleanup } = createTempDb();
  try {
    db.transaction(() => {
      db.run('INSERT INTO projects (id,name,created_at) VALUES (?,?,?)', 't1', 'a', Date.now());
      db.run('INSERT INTO projects (id,name,created_at) VALUES (?,?,?)', 't2', 'b', Date.now());
    });
    assert.equal(db.query('SELECT * FROM projects').length, 2);

    assert.throws(() =>
      db.transaction(() => {
        db.run('INSERT INTO projects (id,name,created_at) VALUES (?,?,?)', 't3', 'c', Date.now());
        throw new Error('boom');
      }),
    );
    assert.equal(db.query('SELECT * FROM projects').length, 2, 'failed transaction must roll back');
  } finally {
    cleanup();
  }
});

test('Db query/run', () => {
  const { db, cleanup } = createTempDb();
  try {
    db.run('INSERT INTO projects (id,name,created_at) VALUES (?,?,?)', 'p1', 'proj', Date.now());
    const rows = db.query('SELECT * FROM projects WHERE id=?', 'p1');
    assert.equal(rows.length, 1);
  } finally {
    cleanup();
  }
});
