import type { McpManager, BundledToolContext } from '../mcp/index.ts';

type BrowserToolHandler = (args: any, ctx?: BundledToolContext) => Promise<unknown>;

/**
 * Register every browser tool under the single bundled `browser` server.
 * registerBundledServer replaces by server name, so all tools must go in one call;
 * registering per tool would leave only the last one listed and routable.
 * The per-call context (agentId, sessionId, signal, notify) reaches each handler (B7 §3.1).
 */
export function registerBrowserServer(
  mcpManager: Pick<McpManager, 'registerBundledServer'>,
  tools: Record<string, BrowserToolHandler>,
  descriptions: Record<string, string>,
  schemas: Record<string, object>,
): void {
  mcpManager.registerBundledServer(
    'browser',
    Object.keys(tools).map((name) => ({
      name,
      description: descriptions[name],
      inputSchema: schemas[name],
    })),
    async (tool, args, ctx) => {
      const handler = tools[tool];
      if (!handler) throw new Error(`Unknown browser tool: ${tool}`);
      return handler(args, ctx);
    },
  );
}
