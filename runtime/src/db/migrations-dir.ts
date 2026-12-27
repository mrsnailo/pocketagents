import { resolve } from 'node:path';
import { existsSync } from 'node:fs';

/**
 * Locate the SQL migrations directory for a database subdirectory (`global` or
 * `project`). Honours `${SUBDIR}_MIGRATIONS_DIR` / `MIGRATIONS_DIR` overrides
 * (used by the embedded Android packaging), then falls back to source-tree
 * locations so the bundle builds and tests run with `host=node`.
 */
export function findMigrationsDir(subdir: string): string {
  const configured = [
    process.env[`${subdir.toUpperCase()}_MIGRATIONS_DIR`],
    process.env.MIGRATIONS_DIR,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  for (const root of configured) {
    for (const candidate of [resolve(root, subdir), root]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  const candidates = [
    // Unpacked Android assets: cwd is filesDir/runtime, migrations sit beside index.js.
    resolve(import.meta.dirname, 'migrations', subdir),
    resolve(process.cwd(), 'migrations', subdir),
    resolve(import.meta.dirname, 'db/migrations', subdir),
    resolve(import.meta.dirname, '../src/db/migrations', subdir),
    resolve(process.cwd(), 'runtime/src/db/migrations', subdir),
    resolve(process.cwd(), 'src/db/migrations', subdir),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return resolve(import.meta.dirname, 'db/migrations', subdir);
}
