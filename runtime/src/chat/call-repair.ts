/**
 * R2 loop guards: what happens to a tool call before it runs.
 *
 * 1. Lossless repair of the arguments (docs/harness-research-2026-11.md §5.1). Only shapes
 *    that carry exactly the same information are changed: a JSON object sent as a JSON string,
 *    a JSON string where the schema wants an object or array, `"3"` where it wants a number,
 *    `"true"` where it wants a boolean. Nothing is guessed, defaulted or dropped, and every
 *    repair is reported so the caller can log it.
 * 2. Validation against the tool's input schema, top level only: required properties and
 *    declared primitive types. Deeper rules stay with the tool.
 * 3. Fault results the model can act on: they name the fault, echo what was received and, for
 *    an unknown name, list the tools that exist.
 */

/** Bound on the echoed arguments in a fault result. */
export const FAULT_ECHO_CAP = 500;
/** Bound on the tool names listed in an unknown-tool result. */
export const FAULT_TOOL_LIST_CAP = 80;

export type ArgumentOutcome =
  | { ok: true; args: Record<string, unknown>; repairs: string[] }
  | { ok: false; fault: string };

type JsonType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';
const JSON_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);

interface ObjectSchema {
  properties: Record<string, unknown>;
  required: string[];
}

function objectSchema(schema: unknown): ObjectSchema {
  const s = schema !== null && typeof schema === 'object' ? schema as { properties?: unknown; required?: unknown } : {};
  const properties = s.properties !== null && typeof s.properties === 'object' && !Array.isArray(s.properties)
    ? s.properties as Record<string, unknown>
    : {};
  const required = Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === 'string') : [];
  return { properties, required };
}

/** Declared types of a property, or null when the schema does not state plain types. */
function declaredTypes(property: unknown): JsonType[] | null {
  if (property === null || typeof property !== 'object') return null;
  const p = property as { type?: unknown; anyOf?: unknown; oneOf?: unknown; allOf?: unknown; enum?: unknown; const?: unknown };
  if (p.anyOf !== undefined || p.oneOf !== undefined || p.allOf !== undefined) return null;
  const raw = typeof p.type === 'string' ? [p.type] : Array.isArray(p.type) ? p.type : null;
  if (!raw || raw.length === 0) return null;
  if (!raw.every((t): t is JsonType => typeof t === 'string' && JSON_TYPES.has(t))) return null;
  return raw;
}

function typeOf(value: unknown): JsonType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  return 'object';
}

function matches(value: unknown, types: JsonType[]): boolean {
  const actual = typeOf(value);
  if (types.includes(actual)) return true;
  return actual === 'integer' && types.includes('number');
}

const NUMERIC = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** The value a string stands for under the declared types, or undefined when no lossless reading exists. */
function decodeString(value: string, types: JsonType[]): { value: unknown; kind: string } | undefined {
  const text = value.trim();
  if (types.includes('object') || types.includes('array')) {
    if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed !== null && typeof parsed === 'object' && matches(parsed, types)) {
          return { value: parsed, kind: `JSON string decoded to ${Array.isArray(parsed) ? 'array' : 'object'}` };
        }
      } catch { /* not JSON: leave as sent */ }
    }
  }
  if ((types.includes('number') || types.includes('integer')) && NUMERIC.test(text)) {
    const n = Number(text);
    if (Number.isFinite(n) && (types.includes('number') || Number.isInteger(n)) && (!Number.isInteger(n) || Number.isSafeInteger(n))) {
      return { value: n, kind: 'numeric string decoded to number' };
    }
  }
  if (types.includes('boolean') && (text === 'true' || text === 'false')) {
    return { value: text === 'true', kind: 'boolean string decoded to boolean' };
  }
  return undefined;
}

/**
 * Parse the raw arguments of a call and apply the lossless repairs. A fault is returned for
 * text that is not JSON or not an object; schema validation is a separate step
 * ([validateToolArguments]) so callers can log repairs before rejecting.
 */
export function repairToolArguments(raw: string | undefined, schema: unknown): ArgumentOutcome {
  const text = (raw ?? '').trim();
  if (text.length === 0) return { ok: true, args: {}, repairs: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 120) : '';
    return { ok: false, fault: `arguments are not valid JSON${detail ? ` (${detail})` : ''}` };
  }
  const repairs: string[] = [];
  if (typeof parsed === 'string') {
    // The whole argument object arrived JSON-encoded twice.
    const inner = parsed.trim();
    if (inner.startsWith('{') && inner.endsWith('}')) {
      try {
        const decoded: unknown = JSON.parse(inner);
        if (decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded)) {
          parsed = decoded;
          repairs.push('arguments: JSON string decoded to object');
        }
      } catch { /* reported below */ }
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, fault: `arguments must be a JSON object, received ${typeOf(parsed)}` };
  }
  const args = { ...(parsed as Record<string, unknown>) };
  const { properties } = objectSchema(schema);
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string') continue;
    const types = declaredTypes(properties[key]);
    if (!types || types.includes('string')) continue;
    const decoded = decodeString(value, types);
    if (decoded) {
      args[key] = decoded.value;
      repairs.push(`${key}: ${decoded.kind}`);
    }
  }
  return { ok: true, args, repairs };
}

/**
 * Check repaired arguments against the tool's schema, top level only. Returns the fault in
 * plain words, or null when the call may run. A null value for an optional property is
 * accepted: models send it for "not set".
 */
export function validateToolArguments(args: Record<string, unknown>, schema: unknown): string | null {
  const { properties, required } = objectSchema(schema);
  const missing = required.filter((name) => args[name] === undefined || (args[name] === null && !declaredTypes(properties[name])?.includes('null')));
  if (missing.length > 0) {
    return `missing required ${missing.length === 1 ? 'property' : 'properties'}: ${missing.join(', ')}`;
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const types = declaredTypes(properties[key]);
    if (!types) continue;
    if (!matches(value, types)) {
      return `property "${key}" must be ${types.join(' or ')}, received ${typeOf(value)}`;
    }
  }
  return null;
}

/** Property names with their declared types, enough for the model to correct a call. */
export function schemaOutline(schema: unknown): { required: string[]; properties: Record<string, string> } {
  const { properties, required } = objectSchema(schema);
  const outline: Record<string, string> = {};
  for (const [name, property] of Object.entries(properties).slice(0, 40)) {
    outline[name] = declaredTypes(property)?.join('|') ?? 'any';
  }
  return { required, properties: outline };
}

function echo(text: string | undefined): string {
  const raw = text ?? '';
  return raw.length > FAULT_ECHO_CAP ? `${raw.slice(0, FAULT_ECHO_CAP)}…[${raw.length - FAULT_ECHO_CAP} more chars]` : raw;
}

/** Result for a call whose name matches no offered tool. */
export function unknownToolResult(calledName: string, rawArguments: string | undefined, availableTools: string[]): string {
  const listed = availableTools.slice(0, FAULT_TOOL_LIST_CAP);
  return JSON.stringify({
    error: 'UNKNOWN_TOOL',
    message: `No tool is named "${calledName.slice(0, 100)}". Nothing ran. Call one of availableTools by its exact name.`,
    received: { name: calledName.slice(0, 100), arguments: echo(rawArguments) },
    availableTools: listed,
    ...(availableTools.length > listed.length ? { moreTools: availableTools.length - listed.length } : {}),
  });
}

/** Result for a call whose arguments cannot be used as sent. */
export function invalidArgumentsResult(tool: string, fault: string, rawArguments: string | undefined, schema: unknown): string {
  return JSON.stringify({
    error: 'INVALID_ARGUMENTS',
    message: `${tool}: ${fault}. Nothing ran. Send the call again with corrected arguments.`,
    received: echo(rawArguments),
    expected: schemaOutline(schema),
  });
}
