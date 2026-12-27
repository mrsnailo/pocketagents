import test from 'node:test';
import assert from 'node:assert';
import { DbConfigManager } from '../../src/config/index.ts';
import { DbToolSettingsManager } from '../../src/tools/settings.ts';
import { createTempDb } from '../helpers/test-utils.ts';

test('tool settings: the flat patch the Settings screen sends changes the provider, and it sticks', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new DbToolSettingsManager(new DbConfigManager(db));
    const before = mgr.listSettings().find((s) => s.id === 'web_search')!;
    const updated = mgr.updateSetting('web_search', { provider: 'duckduckgo' } as any, before.revision);
    assert.deepEqual(updated.config.config, { provider: 'duckduckgo' });
    // A fresh manager (runtime restart) reads the saved value.
    const reloaded = new DbToolSettingsManager(new DbConfigManager(db)).listSettings().find((s) => s.id === 'web_search')!;
    assert.deepEqual(reloaded.config.config, { provider: 'duckduckgo' });
    // The nested form still works.
    const nested = mgr.updateSetting('web_search', { config: { provider: 'brave' } } as any, updated.revision);
    assert.deepEqual(nested.config.config, { provider: 'brave' });
  } finally {
    cleanup();
  }
});
