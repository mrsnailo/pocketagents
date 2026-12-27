import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:https';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  CREDENTIAL_ENV,
  GitCredentialBroker,
  credentialHelperCommand,
  installCredentialHelper,
  shellQuote,
} from '../../src/git/credential-helper.js';
import { GitAccountsService } from '../../src/git/accounts.js';
import { serializeGitSecret } from '../../src/git/credentials.js';
import { buildGitEnv, prepareGitInstallation, GitRunner, hostFromAccountRef } from '../../src/git/index.js';
import { MemoryConfig } from '../helpers/git-accounts.ts';

const TOKEN = 'ghu_helperTokenZZZZZZZZZZZZZZ';

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** Run the helper script the way git does: `<cmd> get` with the request on stdin. */
function runHelper(script: string, env: Record<string, string>, input: string, op = 'get'): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, op], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

describe('credential helper broker', () => {
  let dir: string;
  let script: string;
  let broker: GitCredentialBroker;
  const lookups: string[] = [];

  before(() => {
    // A path with a space and a quote exercises the shell quoting of the helper command.
    dir = join(tmp('pa-cred-'), "state dir's");
    mkdirSync(dir);
    script = installCredentialHelper(dir);
    broker = new GitCredentialBroker({
      scriptPath: script,
      resolve: (host) => {
        lookups.push(host);
        return host === 'github.com' || host === 'git.example.org:8443' ? { username: 'x-access-token', password: TOKEN } : null;
      },
    });
  });

  after(async () => {
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers only https requests for the granted host', async () => {
    const grant = await broker.grant({ hosts: ['GitHub.com'] });
    try {
      const ok = await runHelper(script, grant.env, 'protocol=https\nhost=github.com\npath=o/r.git\n\n');
      assert.strictEqual(ok.code, 0);
      assert.strictEqual(ok.stdout, `username=x-access-token\npassword=${TOKEN}\n`);
      assert.strictEqual(ok.stderr, '');

      for (const input of [
        'protocol=https\nhost=evil.example\n\n',
        'protocol=http\nhost=github.com\n\n',
        'protocol=https\nhost=github.com.evil.example\n\n',
        'host=github.com\n\n',
      ]) {
        const denied = await runHelper(script, grant.env, input);
        assert.strictEqual(denied.code, 0);
        assert.strictEqual(denied.stdout, '', input);
      }
      // store/erase are accepted silently and never forwarded.
      assert.strictEqual((await runHelper(script, grant.env, 'protocol=https\nhost=github.com\n\n', 'store')).stdout, '');
    } finally {
      grant.revoke();
    }
  });

  it('rejects unknown, revoked and exhausted grants', async () => {
    const grant = await broker.grant({ hosts: ['github.com'], maxAnswers: 1 });
    const req = 'protocol=https\nhost=github.com\n\n';
    const forged = { ...grant.env, [CREDENTIAL_ENV.token]: 'f'.repeat(64) };
    assert.strictEqual((await runHelper(script, forged, req)).stdout, '');
    assert.ok((await runHelper(script, grant.env, req)).stdout.includes(TOKEN));
    assert.strictEqual((await runHelper(script, grant.env, req)).stdout, '', 'one answer only');
    grant.revoke();
    assert.strictEqual(broker.activeGrants, 0);
    const grant2 = await broker.grant({ hosts: ['github.com'] });
    grant2.revoke();
    assert.strictEqual((await runHelper(script, grant2.env, req)).stdout, '', 'revoked');
    assert.strictEqual((await runHelper(script, {}, req)).stdout, '', 'no channel');
  });

  it('a per-grant resolver overrides the stored account (token validation)', async () => {
    const grant = await broker.grant({ hosts: ['git.example.org:8443'], resolve: () => ({ username: 'me', password: 'candidate-token' }) });
    try {
      const out = await runHelper(script, grant.env, 'protocol=https\nhost=git.example.org:8443\n\n');
      assert.strictEqual(out.stdout, 'username=me\npassword=candidate-token\n');
    } finally {
      grant.revoke();
    }
  });

  it('real git runs the helper through the shell and gets the credential', async () => {
    const state = tmp('pa-git-state-');
    try {
      const inst = prepareGitInstallation({ stateDir: state, workspacesRoot: state, gitBinary: process.env.POCKETAGENTS_GIT_BINARY });
      assert.ok(inst.binary, 'system git required');
      const grant = await broker.grant({ hosts: ['github.com'] });
      try {
        // Async spawn: the broker answers from this process's event loop.
        const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(inst.binary!, ['-c', 'credential.helper=', '-c', `credential.helper=${grant.helper}`, 'credential', 'fill'], {
            env: { ...buildGitEnv(inst), ...grant.env },
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (c) => (stdout += c));
          child.stderr.on('data', (c) => (stderr += c));
          child.on('close', (status) => resolve({ status, stdout, stderr }));
          child.stdin.end('protocol=https\nhost=github.com\n\n');
        });
        assert.strictEqual(res.status, 0, res.stderr);
        assert.match(res.stdout, new RegExp(`password=${TOKEN}`));
      } finally {
        grant.revoke();
      }
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  it('builds the Android launch command with LD_LIBRARY_PATH inline', () => {
    assert.strictEqual(
      credentialHelperCommand({ nodePath: '/data/app/x/lib/arm64/libnode_bin.so', scriptPath: '/data/user/0/p/files/git/credential-helper.mjs', ldLibraryPath: '/data/app/x/lib/arm64' }),
      "!LD_LIBRARY_PATH='/data/app/x/lib/arm64' '/data/app/x/lib/arm64/libnode_bin.so' '/data/user/0/p/files/git/credential-helper.mjs'",
    );
    assert.strictEqual(shellQuote("a'b"), `'a'\\''b'`);
    assert.throws(() => shellQuote('a\nb'));
    assert.ok(readFileSync(script, 'utf8').startsWith('// Generated by PocketAgents'));
  });

  it('parses account refs', () => {
    assert.strictEqual(hostFromAccountRef('git:github.com'), 'github.com');
    assert.strictEqual(hostFromAccountRef('git:git.example.org:8443'), 'git.example.org:8443');
    assert.strictEqual(hostFromAccountRef('git:github.com:work'), 'github.com');
    assert.strictEqual(hostFromAccountRef('github.com'), undefined);
  });
});

/**
 * End to end through GitRunner and real git against a local HTTPS smart-HTTP endpoint.
 * TLS verification is disabled for this test only, through the runner's internal
 * `config` option; production code never sets http.sslVerify.
 */
describe('GitRunner remote credentials (local HTTPS)', () => {
  let work: string;
  let server: Server | undefined;
  let port = 0;
  const authHeaders: Array<string | undefined> = [];
  let runner: GitRunner;
  let broker: GitCredentialBroker;
  let service: GitAccountsService;
  let skip: string | false = false;

  before(async () => {
    work = tmp('pa-git-https-');
    const key = join(work, 'key.pem');
    const cert = join(work, 'cert.pem');
    const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1'], { encoding: 'utf8' });
    if (gen.status !== 0) {
      skip = 'openssl unavailable';
      return;
    }
    server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      authHeaders.push(req.headers.authorization);
      const expected = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' });
        res.end();
        return;
      }
      const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, '0')}${s}`;
      res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement', 'cache-control': 'no-cache' });
      res.end(`${pkt('# service=git-upload-pack\n')}0000${pkt(`${'0'.repeat(40)} capabilities^{}\0agent=test\n`)}0000`);
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;

    const inst = prepareGitInstallation({ stateDir: join(work, 'state'), workspacesRoot: work, gitBinary: process.env.POCKETAGENTS_GIT_BINARY });
    runner = new GitRunner(inst);
    service = new GitAccountsService({ config: new MemoryConfig(), broadcast: () => {}, onSecretsChanged: (l) => l.forEach((s) => runner.addSecret(s)) });
    broker = new GitCredentialBroker({ scriptPath: installCredentialHelper(join(work, 'state')), resolve: (h) => service.credentialFor(h) });
    runner.setCredentialBroker(broker);
  });

  after(async () => {
    await broker?.close();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    rmSync(work, { recursive: true, force: true });
  });

  const opts = () => ({ root: work, config: { 'http.sslVerify': 'false' }, timeoutMs: 20_000 });

  it('sends the in-memory credential only to the account host', async (t) => {
    if (skip) return t.skip(skip);
    const host = `127.0.0.1:${port}`;
    const url = `https://${host}/o/r.git`;

    // No account: git gets nothing and fails without ever sending credentials.
    authHeaders.length = 0;
    const anon = await runner.run(['ls-remote', '--heads', '--', url], opts());
    assert.notStrictEqual(anon.code, 0);
    assert.ok(authHeaders.every((h) => h === undefined));

    service.setSecret(`git:${host}`, serializeGitSecret({ v: 1, host, kind: 'pat', username: 'x-access-token', token: TOKEN, updatedAt: 1 }));
    authHeaders.length = 0;
    const ok = await runner.run(['ls-remote', '--heads', '--', url], opts());
    assert.strictEqual(ok.code, 0, ok.stderr);
    assert.ok(authHeaders.includes(`Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`));
    assert.strictEqual(broker.activeGrants, 0, 'grant revoked when git exits');

    // A pinned account for another host never gets used for this remote.
    await assert.rejects(runner.run(['ls-remote', '--', url], { ...opts(), accountRef: 'git:github.com' }), /GIT_ACCOUNT_HOST_MISMATCH/);
    // Credentials in URLs and program-running options are refused.
    await assert.rejects(runner.run(['ls-remote', '--', `https://u:${TOKEN}@${host}/o/r.git`], opts()), /GIT_URL_USERINFO_REJECTED/);
    await assert.rejects(runner.run(['ls-remote', '--upload-pack=touch /tmp/x', url], opts()), /GIT_OPTION_REJECTED/);
    assert.ok(!runner.scrub(`token ${TOKEN}`).includes(TOKEN));
  });

  it('resolves a named remote to its configured URL host', async (t) => {
    if (skip) return t.skip(skip);
    const repo = join(work, 'repo');
    mkdirSync(repo);
    await runner.runOk(['init', '--quiet'], { root: repo });
    await runner.runOk(['remote', 'add', 'origin', `https://127.0.0.1:${port}/o/r.git`], { root: repo });
    authHeaders.length = 0;
    const res = await runner.run(['ls-remote', '--heads', 'origin'], { ...opts(), root: repo });
    assert.strictEqual(res.code, 0, res.stderr);
    assert.ok(authHeaders.some((h) => h?.startsWith('Basic ')));
  });
});
