export interface ToolHostExecutionOptions {
  command: string;
  args: string[];
  cwd: string;
  workspaceDir: string;
  spillDir: string;
  runId: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ToolHostExecutionResult {
  status: 'ok' | 'error' | 'timeout' | 'cancelled';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  spillPath?: string;
  durationMs: number;
}

export interface ToolHostAdapter {
  readonly id: string;
  isAvailable(): Promise<boolean>;
  execute(opts: ToolHostExecutionOptions): Promise<ToolHostExecutionResult>;
}