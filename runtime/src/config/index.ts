import type { Db } from '../db/index.js';
import { WRITING_ASSIST_MODEL_KEY, validateWritingAssistModel } from '../chat/writing-assist.ts';
import { MODEL_GROUPS_CONFIG_KEY, validateModelGroupsConfig } from './model-groups.js';
export * from './model-groups.js';

/** Defaults. */
const MAX_REVISIONS_PER_ENTITY = 100;

export type ConfigEntityType = 'agent' | 'skill' | 'mcp_server' | 'preauthorization' | 'app_config';

export interface ConfigHistoryEntry {
  id: number;
  entity_type: ConfigEntityType;
  entity_id: string;
  revision: number;
  snapshot_json: string;
  changed_by: string;
  created_at: number;
}

export interface ConfigManager {
  /** Read a current app_config value by key. Returns null if not set. */
  getConfig(key: string): string | null;

  /**
   * Set an app_config value. Captures the new value in config_history so it
   * can be rolled back later. Returns the new revision number.
   */
  setConfig(key: string, valueJson: string, changedBy: string, expectedRevision?: number): number;

  getRevision(key: string): number;

  /** List config history entries for an entity, oldest-first by revision. */
  getHistory(entityType: ConfigEntityType, entityId: string): ConfigHistoryEntry[];

  /**
   * Restore a prior config_history snapshot to the live entity and write a
   * new history entry recording the rollback. Returns the restored entry.
   * Fail-closed: throws CONFIG_HISTORY_NOT_FOUND if the revision does not exist.
   */
  rollbackConfig(
    entityType: ConfigEntityType,
    entityId: string,
    revision: number,
    changedBy: string,
  ): ConfigHistoryEntry;
}

export class DbConfigManager implements ConfigManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  getConfig(key: string): string | null {
    const rows = this.db.query<{ value_json: string }>(
      'SELECT value_json FROM app_config WHERE key = ?',
      key,
    );
    return rows.length > 0 ? rows[0].value_json : null;
  }

  getRevision(key: string): number {
    return this.currentRevision('app_config', key);
  }

  setConfig(key: string, valueJson: string, changedBy: string, expectedRevision?: number): number {
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
      throw new Error('INVALID_CONFIG_REVISION');
    }
    valueJson = this.validateAppValue(key, valueJson);
    return this.db.transaction(() => {
      const now = Date.now();
      const currentRevision = this.currentRevision('app_config', key);
      if (expectedRevision !== undefined && currentRevision !== expectedRevision) throw new Error('CONFIG_REVISION_CONFLICT');
      const newRevision = currentRevision + 1;

      this.db.run(
        `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        key,
        valueJson,
        now,
      );

      this.recordHistory('app_config', key, valueJson, changedBy, newRevision);
      return newRevision;
    });
  }

  getHistory(entityType: ConfigEntityType, entityId: string): ConfigHistoryEntry[] {
    return this.db.query<ConfigHistoryEntry>(
      'SELECT id, entity_type, entity_id, revision, snapshot_json, changed_by, created_at FROM config_history WHERE entity_type = ? AND entity_id = ? ORDER BY revision ASC',
      entityType,
      entityId,
    );
  }

  rollbackConfig(
    entityType: ConfigEntityType,
    entityId: string,
    revision: number,
    changedBy: string,
  ): ConfigHistoryEntry {
    const rows = this.db.query<ConfigHistoryEntry>(
      'SELECT id, entity_type, entity_id, revision, snapshot_json, changed_by, created_at FROM config_history WHERE entity_type = ? AND entity_id = ? AND revision = ?',
      entityType,
      entityId,
      revision,
    );
    if (rows.length === 0) {
      throw new Error('CONFIG_HISTORY_NOT_FOUND');
    }
    const snapshot = rows[0];
    if (entityType === 'app_config') this.validateAppValue(entityId, snapshot.snapshot_json);
    return this.db.transaction(() => {
      this.applySnapshot(entityType, entityId, snapshot.snapshot_json);

      const newRevision = this.currentRevision(entityType, entityId) + 1;
      this.recordHistory(entityType, entityId, snapshot.snapshot_json, changedBy, newRevision);

      return { ...snapshot, revision: newRevision };
    });
  }

  private validateAppValue(key: string, valueJson: string): string {
    if (key === MODEL_GROUPS_CONFIG_KEY) {
      let input: unknown;
      try { input = JSON.parse(valueJson); } catch { throw new Error('INVALID_MODEL_GROUPS_CONFIG: invalid JSON'); }
      return JSON.stringify(validateModelGroupsConfig(input));
    }
    if (key === WRITING_ASSIST_MODEL_KEY) {
      let input: unknown;
      try { input = JSON.parse(valueJson); } catch { throw new Error('INVALID_ASSIST_MODEL: invalid JSON'); }
      return JSON.stringify(validateWritingAssistModel(input));
    }
    if (key === 'git.github.client_id') {
      // GitHub App client id (public, not a secret). JSON string or {client_id}; "" clears.
      let input: unknown;
      try { input = JSON.parse(valueJson); } catch { throw new Error('INVALID_GITHUB_CLIENT_ID: invalid JSON'); }
      const value = typeof input === 'string' ? input.trim()
        : typeof input === 'object' && input !== null ? (input as { client_id?: unknown }).client_id : undefined;
      if (typeof value !== 'string' || (value !== '' && !/^[A-Za-z0-9._-]{4,80}$/.test(value))) {
        throw new Error('INVALID_GITHUB_CLIENT_ID: expected the GitHub App client id');
      }
      return JSON.stringify(value);
    }
    if (key === 'git.accounts' && /"[^"]*(token|secret|password)[^"]*"\s*:/i.test(valueJson)) {
      // Account metadata only; credentials live in the Android Keystore.
      throw new Error('GIT_ACCOUNTS_SECRET_REJECTED');
    }
    if (/^provider\.[^.]+\.model$/.test(key)) {
      // Old overrides remain in history but new model IDs cannot replace the catalog.
      let input: unknown;
      try { input = JSON.parse(valueJson); } catch { throw new Error('MODEL_CATALOG_MANAGED'); }
      if (typeof input !== 'object' || input === null || Array.isArray(input) || Object.keys(input).length > 0) {
        throw new Error('MODEL_CATALOG_MANAGED');
      }
    }
    return valueJson;
  }

  /** Current head revision for an entity (max revision, 0 if none). */
  private currentRevision(entityType: ConfigEntityType, entityId: string): number {
    const rows = this.db.query<{ max_rev: number | null }>(
      'SELECT MAX(revision) AS max_rev FROM config_history WHERE entity_type = ? AND entity_id = ?',
      entityType,
      entityId,
    );
    return rows[0]?.max_rev ?? 0;
  }

  private recordHistory(
    entityType: ConfigEntityType,
    entityId: string,
    snapshotJson: string,
    changedBy: string,
    revision: number,
  ): void {
    const now = Date.now();
    this.db.run(
      `INSERT INTO config_history (entity_type, entity_id, revision, snapshot_json, changed_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      entityType,
      entityId,
      revision,
      snapshotJson,
      changedBy,
      now,
    );
    // Retention pruning: keep only the most recent MAX_REVISIONS_PER_ENTITY
    // revisions per entity so config_history does not grow without bound.
    this.db.run(
      `DELETE FROM config_history WHERE entity_type = ? AND entity_id = ? AND id NOT IN (
        SELECT id FROM config_history WHERE entity_type = ? AND entity_id = ? ORDER BY revision DESC LIMIT ?
      )`,
      entityType,
      entityId,
      entityType,
      entityId,
      MAX_REVISIONS_PER_ENTITY,
    );
  }

  /** Apply a snapshot_json to the live entity table based on entity type. */
  private applySnapshot(entityType: ConfigEntityType, entityId: string, snapshotJson: string): void {
    const now = Date.now();
    switch (entityType) {
      case 'app_config':
        this.db.run(
          `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          entityId,
          snapshotJson,
          now,
        );
        break;
      case 'agent':
        this.db.run(
          `UPDATE agents SET config_json = ?, updated_at = ? WHERE id = ?`,
          snapshotJson,
          now,
          entityId,
        );
        break;
      case 'mcp_server':
        this.db.run(
          `UPDATE mcp_servers SET config_json = ? WHERE id = ?`,
          snapshotJson,
          entityId,
        );
        break;
    }
  }
}
