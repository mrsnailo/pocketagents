/**
 * MCP tool risk classification. Fail closed: only `annotations.readOnlyHint
 * === true` makes a tool read; anything else (missing annotations, unknown
 * hints) is write and always goes through approval (settings-skills-mcp-spec
 * §4.2 step 3, ui spec R8a G8a.4).
 */
import type { McpToolDefinition } from './index.js';

export type McpToolRisk = 'read' | 'write';

export interface RiskTaggedTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  risk: McpToolRisk;
}

export function riskFromAnnotations(tool: McpToolDefinition): McpToolRisk {
  const annotations = tool.annotations as { readOnlyHint?: unknown } | undefined;
  return annotations?.readOnlyHint === true ? 'read' : 'write';
}

export function withRisk(tools: McpToolDefinition[]): RiskTaggedTool[] {
  return tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, risk: riskFromAnnotations(t) }));
}
