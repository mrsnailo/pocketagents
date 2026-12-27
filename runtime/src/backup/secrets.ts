import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto';
import { BackupError } from './errors.ts';
import { manifestForAad, type Manifest } from './format.ts';

/**
 * secrets.enc (spec "Keys"): provider keys and runtime secrets, encrypted with a key the
 * owner's passphrase derives. scrypt N=2^17, r=8, p=1, 16-byte salt; AES-256-GCM with a
 * 12-byte IV; the AAD is the SHA-256 of manifest.json without its `entries`, so the file
 * cannot be moved into another backup. Plaintext lives only in memory and is never logged.
 */

export const MIN_PASSPHRASE_CHARS = 10;
const KDF = { N: 2 ** 17, r: 8, p: 1 } as const;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_ENTRIES = 500;
const MAX_VALUE_CHARS = 16 * 1024;

export interface SecretsPayload {
  /** Provider id → API key (Android Keystore owns these on the phone). */
  providers: Record<string, string>;
  /** Runtime secret name → value (web search keys, MCP tokens and `${SECRET:…}` values). */
  runtime: Record<string, string>;
}

export function checkPassphrase(passphrase: unknown): string {
  if (typeof passphrase !== 'string' || [...passphrase].length < MIN_PASSPHRASE_CHARS) {
    throw new BackupError('WEAK_PASSPHRASE', `The passphrase needs at least ${MIN_PASSPHRASE_CHARS} characters.`);
  }
  if (passphrase.length > 1024) throw new BackupError('WEAK_PASSPHRASE', 'The passphrase is too long.');
  return passphrase;
}

function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // 128·N·r = 128 MiB of scrypt working memory, freed when the call returns.
    scrypt(passphrase.normalize('NFC'), salt, 32, { ...KDF, maxmem: 256 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

function aadFor(manifest: Omit<Manifest, 'entries'>): Buffer {
  return createHash('sha256').update(manifestForAad({ ...manifest, entries: {} } as Manifest)).digest();
}

function checkPayload(value: unknown): SecretsPayload {
  const bad = () => new BackupError('INVALID_SECRETS', 'The keys in this backup are not in the expected form.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad();
  const o = value as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'providers' && k !== 'runtime')) throw bad();
  const out: SecretsPayload = { providers: {}, runtime: {} };
  for (const group of ['providers', 'runtime'] as const) {
    const g = o[group] ?? {};
    if (!g || typeof g !== 'object' || Array.isArray(g)) throw bad();
    const entries = Object.entries(g as Record<string, unknown>);
    if (entries.length > MAX_ENTRIES) throw bad();
    for (const [name, secret] of entries) {
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(name) || typeof secret !== 'string' || secret.length === 0 || secret.length > MAX_VALUE_CHARS) throw bad();
      out[group][name] = secret;
    }
  }
  return out;
}

export async function encryptSecrets(payload: SecretsPayload, passphrase: string, manifest: Omit<Manifest, 'entries'>): Promise<Buffer> {
  checkPassphrase(passphrase);
  const clean = checkPayload(payload);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveKey(passphrase, salt);
  const plaintext = Buffer.from(JSON.stringify(clean), 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aadFor(manifest));
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.from(JSON.stringify({
      v: 1, kdf: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p,
      salt: salt.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64'), tag: tag.toString('base64'),
    }), 'utf8');
  } finally {
    plaintext.fill(0);
    key.fill(0);
  }
}

/** Throws PASSPHRASE_MISMATCH for a wrong passphrase or a secrets.enc from another backup. */
export async function decryptSecrets(file: Buffer, passphrase: string, manifest: Manifest): Promise<SecretsPayload> {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new BackupError('PASSPHRASE_REQUIRED', 'Type the passphrase to import the keys, or skip the keys.');
  let env: Record<string, unknown>;
  try { env = JSON.parse(file.toString('utf8')) as Record<string, unknown>; } catch { throw new BackupError('INVALID_SECRETS', 'secrets.enc is damaged.'); }
  const fields = ['v', 'kdf', 'N', 'r', 'p', 'salt', 'iv', 'ct', 'tag'];
  if (!env || typeof env !== 'object' || Object.keys(env).some((k) => !fields.includes(k))) throw new BackupError('INVALID_SECRETS', 'secrets.enc is damaged.');
  // Fixed parameters: a hostile file cannot ask for a huge (or trivial) work factor.
  if (env.v !== 1 || env.kdf !== 'scrypt' || env.N !== KDF.N || env.r !== KDF.r || env.p !== KDF.p) throw new BackupError('INVALID_SECRETS', 'secrets.enc uses settings this app does not accept.');
  const b64 = (x: unknown, len?: number) => {
    if (typeof x !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(x)) throw new BackupError('INVALID_SECRETS', 'secrets.enc is damaged.');
    const buf = Buffer.from(x, 'base64');
    if (len !== undefined && buf.length !== len) throw new BackupError('INVALID_SECRETS', 'secrets.enc is damaged.');
    return buf;
  };
  const salt = b64(env.salt, SALT_BYTES);
  const iv = b64(env.iv, IV_BYTES);
  const tag = b64(env.tag, TAG_BYTES);
  const ct = b64(env.ct);
  const key = await deriveKey(passphrase, salt);
  let plaintext: Buffer | null = null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aadFor(manifest));
    decipher.setAuthTag(tag);
    try {
      plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      throw new BackupError('PASSPHRASE_MISMATCH', 'Passphrase does not match.');
    }
    let parsed: unknown;
    try { parsed = JSON.parse(plaintext.toString('utf8')); } catch { throw new BackupError('INVALID_SECRETS', 'The keys in this backup are not in the expected form.'); }
    return checkPayload(parsed);
  } finally {
    plaintext?.fill(0);
    key.fill(0);
  }
}

export function countSecrets(p: SecretsPayload): number {
  return Object.keys(p.providers).length + Object.keys(p.runtime).length;
}
