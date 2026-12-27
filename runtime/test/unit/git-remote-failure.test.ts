import test from 'node:test';
import assert from 'node:assert/strict';
import { remoteFailure } from '../../src/git/remote.ts';
import type { GitResult } from '../../src/git/runner.ts';

const failed = (stderr: string): GitResult => ({ code: 128, stdout: '', stderr, durationMs: 1, truncated: false, timedOut: false, aborted: false });

test('a GitHub 403 on fetch says the app cannot read the repo and where to give it access', () => {
  const e = remoteFailure('fetch', failed("remote: Write access to repository not granted.\nfatal: unable to access 'https://github.com/mrsnailo/flavor-index.git/': The requested URL returned error: 403 Forbidden"));
  assert.equal(e.code, 'GIT_PERMISSION_DENIED');
  assert.match(e.message, /cannot read this repository/);
  assert.match(e.message, /settings\/installations/);
});

test('a GitHub 403 on push says write, and other hosts get no GitHub hint', () => {
  assert.match(remoteFailure('push', failed("fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403")).message, /cannot write/);
  const other = remoteFailure('fetch', failed("fatal: unable to access 'https://gitlab.com/o/r.git/': The requested URL returned error: 403"));
  assert.doesNotMatch(other.message, /Choose repositories/);
});

test('a GitHub 404 points at app access too', () => {
  const e = remoteFailure('fetch', failed("remote: Repository not found.\nfatal: repository 'https://github.com/o/private.git/' not found"));
  assert.equal(e.code, 'GIT_REMOTE_NOT_FOUND');
  assert.match(e.message, /Choose repositories/);
});
