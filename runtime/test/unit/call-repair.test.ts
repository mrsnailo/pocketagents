/**
 * R2 loop guards: lossless argument repair, top-level validation and the fault results a model
 * can act on (src/chat/call-repair.ts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  repairToolArguments, validateToolArguments, unknownToolResult, invalidArgumentsResult, schemaOutline,
  FAULT_ECHO_CAP, FAULT_TOOL_LIST_CAP,
} from '../../src/chat/call-repair.ts';

const schema = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    limit: { type: 'integer' },
    ratio: { type: 'number' },
    deep: { type: 'boolean' },
    filter: { type: 'object' },
    tags: { type: 'array' },
    note: { type: ['string', 'null'] },
    free: {},
  },
  required: ['path'],
};

test('well-formed arguments pass through untouched with no repairs', () => {
  const out = repairToolArguments('{"path":"a.txt","limit":3,"deep":true}', schema);
  assert.deepEqual(out, { ok: true, args: { path: 'a.txt', limit: 3, deep: true }, repairs: [] });
});

test('empty arguments read as an empty object', () => {
  assert.deepEqual(repairToolArguments('', schema), { ok: true, args: {}, repairs: [] });
  assert.deepEqual(repairToolArguments(undefined, schema), { ok: true, args: {}, repairs: [] });
});

test('a double-encoded argument object is decoded and the repair is reported', () => {
  const out = repairToolArguments(JSON.stringify('{"path":"a.txt"}'), schema);
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.deepEqual(out.args, { path: 'a.txt' });
  assert.deepEqual(out.repairs, ['arguments: JSON string decoded to object']);
});

test('JSON strings, numeric strings and boolean strings are decoded where the schema excludes string', () => {
  const out = repairToolArguments(JSON.stringify({
    path: 'a.txt', limit: '12', ratio: '0.5', deep: 'false', filter: '{"ext":"md"}', tags: '["a","b"]',
  }), schema);
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.deepEqual(out.args, { path: 'a.txt', limit: 12, ratio: 0.5, deep: false, filter: { ext: 'md' }, tags: ['a', 'b'] });
  assert.deepEqual(out.repairs, [
    'limit: numeric string decoded to number',
    'ratio: numeric string decoded to number',
    'deep: boolean string decoded to boolean',
    'filter: JSON string decoded to object',
    'tags: JSON string decoded to array',
  ]);
});

test('nothing is guessed: strings stay strings where a string is allowed or no lossless reading exists', () => {
  const out = repairToolArguments(JSON.stringify({
    path: '42', note: 'true', free: '{"a":1}', limit: '1.5', ratio: 'about 3', deep: 'yes', filter: '{broken', tags: '{"a":1}',
  }), schema);
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.deepEqual(out.args, {
    path: '42', note: 'true', free: '{"a":1}', limit: '1.5', ratio: 'about 3', deep: 'yes', filter: '{broken', tags: '{"a":1}',
  });
  assert.deepEqual(out.repairs, []);
});

test('repair never invents or drops properties', () => {
  const out = repairToolArguments('{"extra":"1","limit":"7"}', schema);
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.deepEqual(out.args, { extra: '1', limit: 7 });
});

test('text that is not JSON, or not an object, is a named fault', () => {
  const broken = repairToolArguments('{"path": "a.txt"', schema);
  assert.equal(broken.ok, false);
  if (!broken.ok) assert.match(broken.fault, /^arguments are not valid JSON/);
  const list = repairToolArguments('[1,2]', schema);
  assert.deepEqual(list, { ok: false, fault: 'arguments must be a JSON object, received array' });
  const text = repairToolArguments('"just words"', schema);
  assert.deepEqual(text, { ok: false, fault: 'arguments must be a JSON object, received string' });
});

test('validation names missing required properties and wrong types', () => {
  assert.equal(validateToolArguments({ path: 'a' }, schema), null);
  assert.equal(validateToolArguments({}, schema), 'missing required property: path');
  assert.equal(validateToolArguments({ path: null }, schema), 'missing required property: path');
  assert.equal(validateToolArguments({ path: 'a', limit: 'ten' }, schema), 'property "limit" must be integer, received string');
  assert.equal(validateToolArguments({ path: 'a', limit: 1.5 }, schema), 'property "limit" must be integer, received number');
  assert.equal(validateToolArguments({ path: 'a', ratio: 2 }, schema), null, 'an integer is a number');
  assert.equal(validateToolArguments({ path: 'a', limit: null, note: null }, schema), null, 'null means not set for an optional property');
  assert.equal(validateToolArguments({ path: 'a', unknown: 1, free: [1] }, schema), null, 'undeclared and untyped properties are left to the tool');
  assert.equal(
    validateToolArguments({}, { type: 'object', properties: {}, required: ['a', 'b'] }),
    'missing required properties: a, b',
  );
});

test('a schema without plain types validates nothing', () => {
  const loose = { type: 'object', properties: { v: { anyOf: [{ type: 'string' }, { type: 'number' }] } } };
  assert.equal(validateToolArguments({ v: true }, loose), null);
  assert.deepEqual(repairToolArguments('{"v":"3"}', loose), { ok: true, args: { v: '3' }, repairs: [] });
  assert.equal(validateToolArguments({ v: 1 }, undefined), null);
});

test('unknown-tool result names the fault, echoes the call and lists the tools', () => {
  const result = JSON.parse(unknownToolResult('read_fil', '{"path":"a"}', ['s.read_file', 's.write_file']));
  assert.equal(result.error, 'UNKNOWN_TOOL');
  assert.match(result.message, /No tool is named "read_fil"\. Nothing ran\./);
  assert.deepEqual(result.received, { name: 'read_fil', arguments: '{"path":"a"}' });
  assert.deepEqual(result.availableTools, ['s.read_file', 's.write_file']);
  assert.equal(result.moreTools, undefined);
});

test('fault results are bounded', () => {
  const many = Array.from({ length: FAULT_TOOL_LIST_CAP + 7 }, (_, i) => `t${i}`);
  const unknown = JSON.parse(unknownToolResult('x'.repeat(500), 'a'.repeat(FAULT_ECHO_CAP + 40), many));
  assert.equal(unknown.availableTools.length, FAULT_TOOL_LIST_CAP);
  assert.equal(unknown.moreTools, 7);
  assert.equal(unknown.received.name.length, 100);
  assert.ok(unknown.received.arguments.endsWith('[40 more chars]'));
  const invalid = JSON.parse(invalidArgumentsResult('read_file', 'missing required property: path', 'b'.repeat(FAULT_ECHO_CAP + 1), schema));
  assert.ok(invalid.received.endsWith('[1 more chars]'));
});

test('invalid-arguments result names the fault, echoes the arguments and outlines the schema', () => {
  const result = JSON.parse(invalidArgumentsResult('read_file', 'missing required property: path', '{"limit":3}', schema));
  assert.equal(result.error, 'INVALID_ARGUMENTS');
  assert.equal(result.message, 'read_file: missing required property: path. Nothing ran. Send the call again with corrected arguments.');
  assert.equal(result.received, '{"limit":3}');
  assert.deepEqual(result.expected.required, ['path']);
  assert.equal(result.expected.properties.limit, 'integer');
  assert.equal(result.expected.properties.note, 'string|null');
  assert.equal(result.expected.properties.free, 'any');
  assert.deepEqual(schemaOutline(null), { required: [], properties: {} });
});
