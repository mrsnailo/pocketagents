import { ToolHostAdapter } from '../adapters/toolhost/contract.js';

/** One channel as reported by `agent-reach doctor --json` (keyed by platform). */
export interface ReachDoctorChannel {
  status: 'ok' | 'warn' | 'off' | string;
  name?: string;
  tier?: number;
  backends?: string[];
  active_backend?: string | null;
}

export interface ReachChannel {
  platform: string;
  backend: string | null;
}

/**
 * Discovers which agent-reach channels are usable on the ToolHost.
 *
 * agent-reach is a router, not a search CLI: it has no `search` subcommand.
 * Agents call the reported backend (yt-dlp, Jina Reader, feedparser, ...)
 * directly, so this skill only reports which channels doctor verified as `ok`.
 * `warn` (configured but unverified) and `off` are treated as unavailable.
 */
export class AgentReachSkill {
  private channelsByPlatform = new Map<string, ReachChannel>();
  private initialized = false;

  constructor(
    private readonly toolHost: ToolHostAdapter,
    private readonly workspaceDir: string,
    private readonly spillDir: string
  ) {}

  async probe(): Promise<boolean> {
    this.initialized = false;
    this.channelsByPlatform.clear();
    if (!(await this.toolHost.isAvailable())) return false;

    const result = await this.toolHost.execute({
      command: 'agent-reach',
      args: ['doctor', '--json'],
      cwd: '.',
      workspaceDir: this.workspaceDir,
      spillDir: this.spillDir,
      runId: 'reach-probe',
      // doctor makes live network checks per channel
      timeoutMs: 60_000,
    });
    if (result.status !== 'ok') return false;

    let data: unknown;
    try {
      data = JSON.parse(result.stdout);
    } catch {
      return false;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;

    for (const channel of parseDoctorOutput(data as Record<string, unknown>)) {
      this.channelsByPlatform.set(channel.platform, channel);
    }
    this.initialized = true;
    return true;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  isPlatformSupported(platform: string): boolean {
    return this.channelsByPlatform.has(platform.toLowerCase());
  }

  /** Verified channels with the backend agent-reach selected for each. */
  channels(): ReachChannel[] {
    return [...this.channelsByPlatform.values()];
  }

  /** Re-run probe to refresh available platforms (e.g., after user installs new CLIs). */
  async refresh(): Promise<boolean> {
    return this.probe();
  }
}

function parseDoctorOutput(data: Record<string, unknown>): ReachChannel[] {
  // Legacy/test shape: { platforms: [{ platform, backend, available }] }
  if (Array.isArray(data.platforms)) {
    return (data.platforms as Array<{ platform?: string; backend?: string; available?: boolean }>)
      .filter((p) => p.available && typeof p.platform === 'string')
      .map((p) => ({ platform: p.platform!.toLowerCase(), backend: p.backend ?? null }));
  }
  // Current agent-reach shape: { <platform>: { status, active_backend, ... } }
  const channels: ReachChannel[] = [];
  for (const [platform, value] of Object.entries(data)) {
    if (!value || typeof value !== 'object') continue;
    const channel = value as ReachDoctorChannel;
    if (channel.status === 'ok') {
      channels.push({ platform: platform.toLowerCase(), backend: channel.active_backend ?? null });
    }
  }
  return channels;
}
