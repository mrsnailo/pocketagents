import type { ConfigManager } from '../config/index.js';

export type SearchProvider = 'auto' | 'brave' | 'tavily' | 'duckduckgo';
export type MemorySearchMode = 'local' | 'fts' | 'semantic';
export type Availability = 'available' | 'unsupported' | 'unavailable';
export type SaveState = 'idle' | 'dirty' | 'saving' | 'error';

export interface WebSearchConfig {
  provider: SearchProvider;
}

export interface MemorySearchConfig {
  mode: MemorySearchMode;
  maxResults: number;
}

export interface ShellExecConfig {
  /** Attested backend: 'local', 'termux', or 'none'. */
  backend: 'local' | 'termux' | 'none';
  /** Working directory for bounded execution. */
  workDir: string;
  /** Whether write operations are permitted. */
  allowWrite: boolean;
}

export interface DeviceHealthConfig {
  /** Check interval in seconds. */
  checkIntervalSec: number;
  /** Metrics to track. */
  metrics: string[];
}

export interface CliAgentConfig {
  /** Registered adapter id (never an arbitrary executable path). */
  adapterId: string;
  /** Bounded execution timeout in seconds. */
  timeoutSec: number;
}

export type ToolConfig =
  | { kind: 'web_search'; config: WebSearchConfig }
  | { kind: 'memory_search'; config: MemorySearchConfig }
  | { kind: 'shell_exec'; config: ShellExecConfig }
  | { kind: 'device_health'; config: DeviceHealthConfig }
  | { kind: 'cli_agent'; config: CliAgentConfig };

export interface ToolSettingsState {
  id: string;
  enabled: boolean;
  availability: Availability;
  config: ToolConfig;
  revision: number;
  saveState: SaveState;
  message: string | null;
}

export interface ToolSettingsManager {
  /** List all tool settings with current acknowledged state. */
  listSettings(): ToolSettingsState[];
  /** Patch a single tool's config. Returns the canonical updated state. */
  updateSetting(toolId: string, patch: Partial<ToolConfig>, expectedRevision: number): ToolSettingsState;
  /** Toggle a tool's global enabled state. */
  setEnabled(toolId: string, enabled: boolean): ToolSettingsState;
}

const DEFAULTS: Record<string, ToolConfig> = {
  web_search: { kind: 'web_search', config: { provider: 'auto' } },
  memory_search: { kind: 'memory_search', config: { mode: 'local', maxResults: 20 } },
  shell_exec: { kind: 'shell_exec', config: { backend: 'none', workDir: '', allowWrite: false } },
  device_health: { kind: 'device_health', config: { checkIntervalSec: 300, metrics: ['rss', 'heap'] } },
  cli_agent: { kind: 'cli_agent', config: { adapterId: '', timeoutSec: 30 } },
};

export class DbToolSettingsManager implements ToolSettingsManager {
  private config: ConfigManager;
  private enabledState: Map<string, boolean> = new Map();
  private availabilityState: Map<string, Availability> = new Map();
  private revisionState: Map<string, number> = new Map();

  constructor(config: ConfigManager) {
    this.config = config;
    this.loadDefaults();
  }

  private loadDefaults(): void {
    for (const [id, def] of Object.entries(DEFAULTS)) {
      const stored = this.config.getConfig(`tool.${id}`);
      const enabledStored = this.config.getConfig(`tool.${id}.enabled`);
      // Restore the actual head revision from config history (survives runtime process restarts)
      const history = this.config.getHistory('app_config', `tool.${id}`);
      const headRevision = history.length > 0 ? history[history.length - 1].revision : 0;
      if (stored) {
        try {
          const parsed = JSON.parse(stored) as ToolConfig;
          if (parsed.kind === id) {
      let enabledFromStored = this.enabledState.get(id) ?? true;
            if (enabledStored !== null && enabledStored !== undefined) {
              try {
                const parsedEnabled = JSON.parse(enabledStored);
                enabledFromStored = parsedEnabled.enabled ?? enabledFromStored;
              } catch {
                enabledFromStored = enabledStored === 'true';
              }
            }
            // Availability derives from host capability, not from saved config.
            // Saving config for an unsupported tool must not make it appear available.
            const hostAvailability = this.inferAvailability(id);
            this.enabledState.set(id, enabledFromStored);
            this.availabilityState.set(id, hostAvailability);
            this.revisionState.set(id, headRevision);
          }
        } catch {
          /* ignore malformed stored config, use defaults below */
        }
      }
      if (!this.enabledState.has(id)) {
        // Default to enabled, matching execution paths (ToolGateway, mcp.call_tool,
        // CliAgentAdapter all execute when no config entry exists).
        this.enabledState.set(id, true);
        this.availabilityState.set(id, this.inferAvailability(id));
        this.revisionState.set(id, headRevision);
      }
    }
  }

  private inferAvailability(id: string): Availability {
    switch (id) {
      case 'web_search': return 'available';
      case 'memory_search': return 'available';
      case 'shell_exec': return 'unsupported';
      case 'device_health': return 'available';
      case 'cli_agent': return 'unsupported';
      default: return 'unsupported';
    }
  }

  listSettings(): ToolSettingsState[] {
    return Object.entries(DEFAULTS).map(([id, def]) => {
      const stored = this.config.getConfig(`tool.${id}`);
      let config: ToolConfig = def;
      if (stored) {
        try {
          const parsed = JSON.parse(stored) as ToolConfig;
          if (parsed.kind === id) config = parsed;
        } catch {
          /* use default */
        }
      }
      const enabledStored = this.config.getConfig(`tool.${id}.enabled`);
      let enabledFromStored = this.enabledState.get(id) ?? false;
      if (enabledStored !== null && enabledStored !== undefined) {
        try {
          const parsedEnabled = JSON.parse(enabledStored);
          enabledFromStored = parsedEnabled.enabled ?? enabledFromStored;
        } catch {
          enabledFromStored = enabledStored === 'true';
        }
      }
      const history = this.config.getHistory('app_config', `tool.${id}`);
      const headRevision = history.length > 0 ? history[history.length - 1].revision : 0;
      return {
        id,
        enabled: enabledFromStored,
        availability: this.availabilityState.get(id) ?? 'unsupported',
        config,
        revision: headRevision,
        saveState: 'idle',
        message: null,
      };
    });
  }

  updateSetting(toolId: string, patch: Partial<ToolConfig>, expectedRevision: number): ToolSettingsState {
    const current = this.listSettings().find((s) => s.id === toolId);
    if (!current) throw new Error(`Unknown tool: ${toolId}`);

    // Honor expected revision against current database head (config.set/rollback
    // may change it after this manager starts)
    const history = this.config.getHistory('app_config', `tool.${toolId}`);
    const headRevision = history.length > 0 ? history[history.length - 1].revision : 0;
    if (expectedRevision !== headRevision) {
      throw new Error(`REVISION_CONFLICT: expected ${expectedRevision}, current ${headRevision}`);
    }

    let nextConfig: ToolConfig = current.config;
    if (patch.kind && patch.kind !== current.config.kind) {
      nextConfig = { kind: patch.kind, config: this.defaultConfigFor(patch.kind) };
    }
    // Accept { config: {...} } and the flat form the Settings screen sends ({ provider: 'brave' }).
    // The flat form used to be ignored: the revision moved but nothing changed.
    const { kind: _kind, config: nested, ...flat } = patch as Partial<ToolConfig> & Record<string, unknown>;
    const changes = (nested && typeof nested === 'object' ? nested : flat) as Record<string, unknown>;
    nextConfig = { ...nextConfig, config: { ...current.config.config, ...changes } };

    const valueJson = JSON.stringify(nextConfig);
    const revision = this.config.setConfig(`tool.${toolId}`, valueJson, 'settings-ui');
    this.revisionState.set(toolId, revision);

    // Preserve enabled state and availability — config save does not change them
    return {
      id: toolId,
      enabled: current.enabled,
      availability: current.availability,
      config: nextConfig,
      revision,
      saveState: 'idle',
      message: null,
    };
  }

  setEnabled(toolId: string, enabled: boolean): ToolSettingsState {
    const current = this.listSettings().find((s) => s.id === toolId);
    if (!current) throw new Error(`Unknown tool: ${toolId}`);
    this.enabledState.set(toolId, enabled);
    return {
      ...current,
      enabled,
      saveState: 'idle',
      message: null,
    };
  }

  /** Get the current config for a tool (for execution paths to consume). */
  getToolConfig(toolId: string): ToolConfig | null {
    const current = this.listSettings().find((s) => s.id === toolId);
    return current ? current.config : null;
  }

  /** Check whether a tool is globally enabled (for execution paths to consume). */
  isToolEnabled(toolId: string): boolean {
    return this.enabledState.get(toolId) ?? false;
  }

  private defaultConfigFor(kind: string): ToolConfig {
    switch (kind) {
      case 'web_search': return DEFAULTS.web_search;
      case 'memory_search': return DEFAULTS.memory_search;
      case 'shell_exec': return DEFAULTS.shell_exec;
      case 'device_health': return DEFAULTS.device_health;
      case 'cli_agent': return DEFAULTS.cli_agent;
      default: return DEFAULTS.web_search;
    }
  }
}
