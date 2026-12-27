import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface DbConfig {
  path: string;
  migrationsDir: string;
}

export class Db {
  private db: DatabaseSync;
  /**
   * Prepared statements are immutable once compiled, so the same SQL can be
   * reused for the lifetime of the connection. Compiling on every helper call
   * (the previous behaviour) costs a parse/plan cycle on every hot-path query.
   */
  private statementCache = new Map<string, StatementSync>();
  private closed = false;

  constructor(config: DbConfig) {
    this.db = new DatabaseSync(config.path);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.migrate(config.migrationsDir);
  }

  private migrate(dir: string) {
    this.db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER)');
    const applied = new Set(
      (this.db.prepare('SELECT name FROM _migrations').all() as { name: string }[]).map((r) => r.name)
    );
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      if (applied.has(f)) continue;
      const sql = readFileSync(join(dir, f), 'utf8');
      this.db.exec('BEGIN');
      this.db.exec(sql);
      this.prepareStatement('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(f, Date.now());
      this.db.exec('COMMIT');
    }
  }

  /** Compile (once) and cache a prepared statement for this connection. */
  prepareStatement(sql: string): StatementSync {
    let stmt = this.statementCache.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statementCache.set(sql, stmt);
    }
    return stmt;
  }

  /** Number of prepared statements currently cached (diagnostics for tests/health). */
  get preparedStatementCount(): number {
    return this.statementCache.size;
  }

  /**
   * Run `fn` inside a single SQLite transaction. Used to coalesce several
   * writes into one fsync instead of committing each statement separately.
   */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* connection may already be unwound */
      }
      throw e;
    }
  }

  query<T = any>(sql: string, ...params: any[]): T[] {
    return this.prepareStatement(sql).all(...params) as T[];
  }

  run(sql: string, ...params: any[]) {
    return this.prepareStatement(sql).run(...params);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    // Statements borrow the connection; drop them before it goes away.
    this.statementCache.clear();
    this.db.close();
  }
}
