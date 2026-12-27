/**
 * Connection hint (roadmap R3): one short system line that names the owner's apps this agent
 * has no tools for and points at Settings › Connections. Without it a model asked about the
 * calendar or mail either says it cannot help or makes something up.
 *
 * The text depends only on the agent's tool set, so it stays the same for a session and
 * does not move the cached prompt prefix.
 */

interface ToolRef {
  tool: string;
  serverName?: string;
}

interface Connectable {
  label: string;
  has: (tools: readonly ToolRef[]) => boolean;
}

const byTool = (prefix: string) => (tools: readonly ToolRef[]) => tools.some((t) => t.tool.startsWith(prefix));
const byServer = (name: string) => (tools: readonly ToolRef[]) =>
  tools.some((t) => (t.serverName ?? '').toLowerCase().includes(name));

/** What Settings › Connections offers, in the order the page lists it. */
const CONNECTABLE: readonly Connectable[] = [
  { label: 'calendar', has: byTool('calendar_') },
  { label: 'mail', has: byTool('mail_') },
  { label: 'GitHub', has: byTool('github_') },
  { label: 'Notion', has: byServer('notion') },
  { label: 'Linear', has: byServer('linear') },
  { label: 'Sentry', has: byServer('sentry') },
  { label: 'Stripe', has: byServer('stripe') },
  { label: 'Asana', has: byServer('asana') },
];

/** The hint for an agent holding `tools`, or '' when it already has every listed connection. */
export function connectionHint(tools: Iterable<ToolRef>): string {
  const list = [...tools];
  const missing = CONNECTABLE.filter((c) => !c.has(list)).map((c) => c.label);
  if (missing.length === 0) return '';
  // R6: an agent with Self-setup can ask for what is already connected.
  const canRequest = list.some((t) => t.tool === 'agent_request_tools');
  return [
    `Connections: you have no tools for the owner's ${missing.join(', ')}.`,
    canRequest
      ? 'If a task needs one of them (or another app), do not guess or invent its contents. Ask for it with agent_request_tools (calendar and mail are built in; an app must already be connected by the owner in Settings › Connections), or propose a server with mcp_add, and continue with what you can do.'
      : 'If a task needs one of them (or another app), do not guess or invent its contents. Say that the owner can connect it in Settings › Connections and then give it to you in this agent\'s settings, and continue with what you can do.',
  ].join(' ');
}
