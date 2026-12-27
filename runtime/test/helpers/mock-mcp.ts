/**
 * Plain MCP server on loopback for tests (no auth): streamable HTTP with JSON answers.
 * Tools: `find_companies` (read only) and `add_note` (writes).
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockMcp { url: string; calls: Array<{ name: string; args: unknown }>; close(): Promise<void> }

export async function startMockMcp(opts: { status?: number } = {}): Promise<MockMcp> {
  const calls: MockMcp['calls'] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (opts.status) { res.writeHead(opts.status, { 'www-authenticate': 'Bearer' }); res.end(); return; }
      let msg: any;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      const reply = (result: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })); };
      if (msg.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-crm', version: '1' } });
      if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
      if (msg.method === 'tools/list') return reply({ tools: [
        { name: 'find_companies', description: 'Find companies by keyword', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }, annotations: { readOnlyHint: true } },
        { name: 'add_note', description: 'Add a note to a company', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
      ] });
      if (msg.method === 'tools/call') {
        calls.push({ name: msg.params?.name, args: msg.params?.arguments });
        return reply({ content: [{ type: 'text', text: JSON.stringify({ companies: [{ name: 'Acme Coffee', city: 'Berlin' }] }) }] });
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/mcp`, calls, close: () => new Promise((r) => server.close(() => r())) };
}
