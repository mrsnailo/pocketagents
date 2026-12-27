import type { Db } from '../db/index.js';

/** Missing credentials make the Router immediately try the next provider. */
export class ProviderKeyMissingError extends Error {
  readonly provider: string;
  constructor(provider: string) {
    super(`PROVIDER_KEY_MISSING: no API key configured for provider '${provider}'`);
    this.name = 'ProviderKeyMissingError';
    this.provider = provider;
  }
}

const SECRET_NAMES = {
  gemini: 'gemini_api_key', groq: 'groq_api_key', opencode: 'opencode_api_key',
  kilo: 'kilo_api_key', nvidia: 'nvidia_api_key', openrouter: 'openrouter_api_key',
} as const;

// The Db object scopes a live runtime, never a persistence location for credentials.
// Native Keystore bootstrap must supply fresh in-memory values after process exit.
const runtimeCredentials = new WeakMap<Db, Map<string, string>>();

export function isProviderSecretName(name: string): boolean {
  return Object.values(SECRET_NAMES).some(value => value === name);
}

export function setRuntimeProviderSecret(db: Db, name: string, value: string | undefined): void {
  const provider = Object.entries(SECRET_NAMES).find(([, secret]) => secret === name)?.[0];
  if (!provider) throw new Error('UNSUPPORTED_PROVIDER_SECRET');
  let credentials = runtimeCredentials.get(db);
  if (!credentials) { credentials = new Map(); runtimeCredentials.set(db, credentials); }
  if (value) credentials.set(provider, value);
  else credentials.delete(provider);
}

/** Native handoff first, host environment second. Provider rows in SQLite are never read. */
export function resolveApiKey(provider: string, db?: Db): string {
  if (!Object.hasOwn(SECRET_NAMES, provider)) throw new ProviderKeyMissingError(provider);
  const memory = db ? runtimeCredentials.get(db)?.get(provider) : undefined;
  if (memory) return memory;
  const env = process.env[`${provider.toUpperCase()}_API_KEY`];
  if (typeof env === 'string' && env.length > 0) return env;
  throw new ProviderKeyMissingError(provider);
}

/** Secret name of a provider's API key (`openrouter` → `openrouter_api_key`), or undefined. */
export function providerSecretName(provider: string): string | undefined {
  return Object.hasOwn(SECRET_NAMES, provider) ? SECRET_NAMES[provider as keyof typeof SECRET_NAMES] : undefined;
}

/**
 * Provider keys this runtime holds in memory (handed over from the Android Keystore at
 * start). Used only to write a passphrase-encrypted backup; never logged or persisted.
 */
export function runtimeProviderKeys(db: Db): Record<string, string> {
  return Object.fromEntries(runtimeCredentials.get(db) ?? new Map<string, string>());
}
