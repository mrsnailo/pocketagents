/**
 * What a project import carries. The values mirror shared/protocol/import-rules.json, which is
 * also what the phone's own import (android ImportRules.kt) and the runtime are checked against.
 */

/** Never imported: VCS data, dependency folders, OS junk and env files that usually hold secrets. */
export const IMPORT_EXCLUDES: readonly string[] = ['.git', 'node_modules', '.DS_Store', 'Thumbs.db', '.env', '.env.*', '__pycache__', '.venv'];
/** Raw bytes per `projects.files.put|get` frame. */
export const IMPORT_CHUNK_BYTES = 512 * 1024;
export const IMPORT_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const IMPORT_MAX_FILES = 20_000;
export const IMPORT_DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;

/**
 * A matcher over project-relative paths with `/` separators. `*` matches within one path
 * segment and `?` one character; a pattern without `/` matches any segment name.
 */
export function importExcludeMatcher(patterns: readonly string[]): (rel: string) => boolean {
  const res = patterns.map((p) => {
    const body = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    return p.includes('/') ? new RegExp(`^${body.replace(/^\\\//, '')}(/|$)`) : new RegExp(`(^|/)${body}(/|$)`);
  });
  return (rel) => res.some((r) => r.test(rel));
}
