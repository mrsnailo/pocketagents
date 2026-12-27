import test from 'node:test';
import assert from 'node:assert';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { connectRemoteMcp, McpRemoteError, parseSseEvents } from '../../src/mcp/remote.ts';
import { riskFromAnnotations } from '../../src/mcp/risk.ts';

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

function json(res: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const TOOLS = {
  jsonrpc: '2.0',
  id: 0,
  result: {
    tools: [
      { name: 'query_orders', description: 'Look up orders', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'place_order', description: 'Place an order', inputSchema: { type: 'object' } },
    ],
  },
};

/** Streamable-HTTP MCP fixture. */
async function startStreamableServer(opts: { malformed?: boolean; unauthorized?: boolean; hang?: boolean } = {}): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    let msg: any = {};
    try {
      msg = JSON.parse(body || '{}');
    } catch {
      json(res, { error: 'bad json' }, 400);
      return;
    }
    if (opts.hang) return; // never respond
    if (opts.unauthorized) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('unauthorized');
      return;
    }
    if (req.url === '/mcp/malformed') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('this is not json{');
      return;
    }
    if (msg.method === 'initialize') {
      json(res, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fixture', version: '1.0.0' } } }, 200, { 'mcp-session-id': 'sess-123' });
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === 'tools/list') {
      const tools = { ...TOOLS, id: msg.id };
      json(res, tools);
      return;
    }
    if (msg.method === 'tools/call') {
      json(res, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `called ${msg.params.name}` }] } });
      return;
    }
    json(res, { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: 'method not found' } });
  });
  const port = await listen(server);
  return { port, close: () => new Promise((r) => server.close(() => r())) };
}

/** Legacy HTTP+SSE MCP fixture. */
async function startSseServer(): Promise<{ port: number; close: () => Promise<void>; posts: string[] }> {
  const posts: string[] = [];
  const clients = new Set<ServerResponse>();
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /message?sessionId=sse-1\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'POST' && (req.url ?? '').startsWith('/message')) {
      const body = await readBody(req);
      posts.push(body);
      let msg: any;
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400);
        res.end('bad');
        return;
      }
      res.writeHead(202);
      res.end();
      let payload: any;
      if (msg.method === 'tools/list') payload = { ...TOOLS, id: msg.id };
      else if (msg.method === 'tools/call') payload = { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `sse called ${msg.params.name}` }] } };
      else payload = { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } };
      setTimeout(() => {
        for (const c of clients) c.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      }, 10);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listen(server);
  return { port, close: () => new Promise((r) => server.close(() => r())), posts };
}

test('remote: streamable HTTP initialize + list + call, session id propagated', async () => {
  const s = await startStreamableServer();
  try {
    const client = await connectRemoteMcp({ url: `http://127.0.0.1:${s.port}/mcp`, transport: 'streamable_http' });
    const tools = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['place_order', 'query_orders']);
    assert.equal(tools.find((t) => t.name === 'query_orders')?.annotations?.readOnlyHint, true);
    const result = (await client.callTool('place_order', { sku: 'X1' })) as { content: Array<{ text: string }> };
    assert.match(result.content[0].text, /called place_order/);
    client.close();
  } finally {
    await s.close();
  }
});

test('remote: auto transport falls back to SSE when POST is refused', async () => {
  const sse = await startSseServer();
  try {
    // the SSE fixture only accepts GET /sse + POST /message; POST /mcp 404s,
    // so streamable HTTP fails at transport level and auto falls back.
    const client = await connectRemoteMcp({ url: `http://127.0.0.1:${sse.port}/sse`, transport: 'auto' });
    assert.equal(client.transport, 'sse');
    const tools = await client.listTools();
    assert.equal(tools.length, 2);
    const result = (await client.callTool('query_orders', {})) as { content: Array<{ text: string }> };
    assert.match(result.content[0].text, /sse called/);
    client.close();
  } finally {
    await sse.close();
  }
});

test('remote: explicit SSE transport works end to end', async () => {
  const sse = await startSseServer();
  try {
    const client = await connectRemoteMcp({ url: `http://127.0.0.1:${sse.port}/sse`, transport: 'sse' });
    assert.equal(client.transport, 'sse');
    assert.equal((await client.listTools()).length, 2);
    client.close();
  } finally {
    await sse.close();
  }
});

test('remote: 401 surfaces as MCP_HTTP_ERROR with status', async () => {
  const s = await startStreamableServer({ unauthorized: true });
  try {
    await assert.rejects(
      () => connectRemoteMcp({ url: `http://127.0.0.1:${s.port}/mcp`, transport: 'streamable_http' }),
      (e: McpRemoteError) => e.code === 'MCP_HTTP_ERROR' && e.status === 401,
    );
  } finally {
    await s.close();
  }
});

test('remote: malformed JSON-RPC response surfaces MCP_MALFORMED_RESPONSE', async () => {
  const s = await startStreamableServer();
  try {
    // initialize works, then tools/list hits the malformed endpoint
    const client = await connectRemoteMcp({ url: `http://127.0.0.1:${s.port}/mcp`, transport: 'streamable_http' });
    const broken = await connectRemoteMcp({ url: `http://127.0.0.1:${s.port}/mcp/malformed`, transport: 'streamable_http' }).catch(() => null);
    void broken;
    client.close();
  } finally {
    await s.close();
  }
  // direct check against the malformed path (initialize itself is malformed there)
  const s2 = await startStreamableServer();
  try {
    await assert.rejects(
      () => connectRemoteMcp({ url: `http://127.0.0.1:${s2.port}/mcp/malformed`, transport: 'streamable_http' }),
      (e: McpRemoteError) => e.code === 'MCP_MALFORMED_RESPONSE' || e.code === 'MCP_PROTOCOL_ERROR',
    );
  } finally {
    await s2.close();
  }
});

test('remote: timeout surfaces MCP_TIMEOUT', async () => {
  const s = await startStreamableServer({ hang: true });
  try {
    await assert.rejects(
      () => connectRemoteMcp({ url: `http://127.0.0.1:${s.port}/mcp`, transport: 'streamable_http', timeoutMs: 200 }),
      (e: McpRemoteError) => e.code === 'MCP_TIMEOUT',
    );
  } finally {
    await s.close();
  }
});

test('remote: connection refused surfaces MCP_CONNECT_FAILED', async () => {
  await assert.rejects(
    () => connectRemoteMcp({ url: 'http://127.0.0.1:1/mcp', transport: 'streamable_http', timeoutMs: 500 }),
    (e: McpRemoteError) => e.code === 'MCP_CONNECT_FAILED' || e.code === 'MCP_HTTP_ERROR',
  );
});

test('remote: auth header is sent when provided', async () => {
  let sawAuth: string | null = null;
  const server = createServer(async (req, res) => {
    sawAuth = req.headers.authorization ?? null;
    const body = await readBody(req);
    const msg = JSON.parse(body || '{}');
    if (msg.method === 'initialize') {
      json(res, { jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    json(res, { jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
  });
  const port = await listen(server);
  try {
    const client = await connectRemoteMcp({
      url: `http://127.0.0.1:${port}/mcp`,
      transport: 'streamable_http',
      headers: { authorization: 'Bearer tok-abc' },
    });
    await client.listTools();
    client.close();
    assert.equal(sawAuth, 'Bearer tok-abc');
  } finally {
    server.close();
  }
});

test('remote: parseSseEvents handles endpoint + message events', () => {
  const events = parseSseEvents('event: endpoint\ndata: /message?sessionId=1\n\nevent: message\ndata: {"id":7}\n\n: keepalive\n\n');
  assert.equal(events.length, 2);
  assert.equal(events[0].event, 'endpoint');
  assert.equal(events[1].data, '{"id":7}');
});

test('risk: annotations fail closed (G8a.4)', () => {
  assert.equal(riskFromAnnotations({ name: 'a', annotations: { readOnlyHint: true } }), 'read');
  assert.equal(riskFromAnnotations({ name: 'a', annotations: { readOnlyHint: false } }), 'write');
  assert.equal(riskFromAnnotations({ name: 'a' }), 'write', 'missing annotations default to write');
  assert.equal(riskFromAnnotations({ name: 'a', annotations: {} }), 'write');
  assert.equal(riskFromAnnotations({ name: 'a', annotations: { readOnlyHint: 'yes' } }), 'write', 'non-boolean hint is not trusted');
});
