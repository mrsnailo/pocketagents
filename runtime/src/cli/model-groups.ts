import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Db } from '../db/index.js';
import { findMigrationsDir } from '../db/migrations-dir.js';
import { DbConfigManager, type ConfigManager } from '../config/index.js';
import {
  MODEL_GROUPS_CONFIG_KEY,
  defaultModelGroupsConfig,
  modelGroupsCatalog,
  validateModelGroupsConfig,
  type ModelGroupsConfig,
} from '../config/model-groups.js';

const MAX_CONFIG_FILE_BYTES = 16_384;

/** A single strict document is shared by Settings, the CLI, and startup imports. */
export function readModelGroupsConfigFile(path: string): ModelGroupsConfig {
  if (statSync(path).size > MAX_CONFIG_FILE_BYTES) throw new Error('MODEL_GROUPS_CONFIG_FILE_TOO_LARGE');
  const contents = readFileSync(path, 'utf8');
  let parsed: unknown;
  try { parsed = JSON.parse(contents); } catch { throw new Error('INVALID_MODEL_GROUPS_CONFIG: expected JSON'); }
  return validateModelGroupsConfig(parsed);
}

export function persistModelGroupsConfig(config: ConfigManager, value: ModelGroupsConfig, changedBy: string): void {
  const canonical = JSON.stringify(validateModelGroupsConfig(value));
  // An unchanged startup file does not create another history revision each boot.
  if (config.getConfig(MODEL_GROUPS_CONFIG_KEY) !== canonical) {
    config.setConfig(MODEL_GROUPS_CONFIG_KEY, canonical, changedBy);
  }
}

interface CliOptions {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  dataDir?: string;
}

const USAGE = `PocketAgents model groups (Fast / Pro)
  config model-groups validate FILE
  config model-groups show [--data-dir DIR]
  config model-groups catalog [--data-dir DIR]
  config model-groups import FILE [--data-dir DIR]
  config model-groups export FILE [--data-dir DIR]
  config model-groups order fast|pro --providers PROVIDER,... [--data-dir DIR]
Providers must be a permutation of opencode,kilo,gemini,nvidia,groq,openrouter.
Use the same DATA_DIR as the running app. No provider models or secrets are accepted.\n`;

function writeConfigFile(path: string, value: ModelGroupsConfig): void {
  const target = resolve(path);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, target);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** Host and bundled Android entrypoint. Returns an exit status without starting a bridge. */
export function runModelGroupsCli(argv: string[], options: CliOptions = {}): number {
  const out = options.stdout ?? ((value: string) => process.stdout.write(value));
  const err = options.stderr ?? ((value: string) => process.stderr.write(value));
  let db: Db | undefined;
  try {
    const args = [...argv];
    if (args[0] === 'model-groups') args.shift();
    let dataDir = options.dataDir ?? process.env.DATA_DIR ?? './data';
    let providers: string | undefined;
    const positional: string[] = [];
    let sawDataDir = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--data-dir' || arg === '--providers') {
        const value = args[++i];
        if (!value || value.startsWith('--')) throw new Error(`MISSING_OPTION_VALUE: ${arg}`);
        if (arg === '--data-dir') {
          if (sawDataDir) throw new Error('DUPLICATE_OPTION: --data-dir');
          dataDir = value;
          sawDataDir = true;
        } else {
          if (providers !== undefined) throw new Error('DUPLICATE_OPTION: --providers');
          providers = value;
        }
      } else if (arg.startsWith('--')) throw new Error('UNKNOWN_OPTION');
      else positional.push(arg);
    }
    const [command, argument, ...extra] = positional;
    if (!command || command === 'help') { out(USAGE); return 0; }
    if (extra.length > 0) throw new Error('UNEXPECTED_ARGUMENT');
    const fileCommand = command === 'validate' || command === 'import' || command === 'export';
    if (!['validate', 'show', 'catalog', 'import', 'export', 'order'].includes(command)) throw new Error('UNKNOWN_COMMAND');
    if ((fileCommand || command === 'order') && !argument) throw new Error('MISSING_ARGUMENT');
    if ((command === 'show' || command === 'catalog') && argument) throw new Error('UNEXPECTED_ARGUMENT');
    if (command !== 'order' && providers !== undefined) throw new Error('UNEXPECTED_OPTION: --providers');
    // Read and validate imports before opening a DB or creating the data directory.
    const imported = command === 'validate' || command === 'import' ? readModelGroupsConfigFile(resolve(argument)) : undefined;
    if (command === 'validate') {
      out(`${JSON.stringify({ valid: true, config: imported }, null, 2)}\n`);
      return 0;
    }
    const groupNames: Record<string, '@fast' | '@reasoning'> = { fast: '@fast', '@fast': '@fast', pro: '@reasoning', reasoning: '@reasoning', '@reasoning': '@reasoning' };
    const group = command === 'order' ? groupNames[argument] : undefined;
    if (command === 'order' && (!group || !providers)) throw new Error('ORDER_REQUIRES_GROUP_AND_PROVIDERS');
    // Validate the proposed permutation before touching persistence, even on a fresh install.
    const requestedOrder = providers?.split(',').map((value) => value.trim());
    if (group) {
      const probe = defaultModelGroupsConfig();
      validateModelGroupsConfig({ ...probe, groups: { ...probe.groups, [group]: { order: requestedOrder } } });
    }
    const dbPath = dataDir === ':memory:' ? ':memory:' : resolve(dataDir, 'global.db');
    const mutating = command === 'import' || command === 'order';
    if (dbPath === ':memory:' || existsSync(dbPath) || mutating) {
      if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
      db = new Db({ path: dbPath, migrationsDir: findMigrationsDir('global') });
    }
    const manager = db ? new DbConfigManager(db) : undefined;
    const saved = manager?.getConfig(MODEL_GROUPS_CONFIG_KEY);
    let config = saved ? validateModelGroupsConfig(JSON.parse(saved)) : defaultModelGroupsConfig();
    if (imported) {
      config = imported;
      persistModelGroupsConfig(manager!, config, 'cli:model-groups-import');
    } else if (group) {
      config = validateModelGroupsConfig({ ...config, groups: { ...config.groups, [group]: { order: requestedOrder } } });
      persistModelGroupsConfig(manager!, config, 'cli:model-groups-order');
    }
    if (command === 'export') writeConfigFile(argument, config);
    out(`${JSON.stringify(command === 'catalog' ? modelGroupsCatalog(config) : config, null, 2)}\n`);
    return 0;
  } catch (error) {
    err(`${error instanceof Error ? error.message : 'MODEL_GROUPS_CONFIG_ERROR'}\n`);
    return 1;
  } finally {
    db?.close();
  }
}
