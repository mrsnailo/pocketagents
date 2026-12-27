import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSearchTool } from '../../src/tools/web-search.ts';
import { isToolSideEffecting } from '../../src/tools/gateway.ts';
import { McpManager } from '../../src/mcp/index.ts';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

function installFetchStub(
  handler: (req: Request) => Response | Promise<Response>,
): () => void {
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handler(req);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html' },
  });
}

// ---------------------------------------------------------------------------
// Brave Search provider
// ---------------------------------------------------------------------------

test('Brave: parses JSON web results into search entries', async () => {
  const remove = installFetchStub((req) => {
    assert.equal(req.headers.get('X-Subscription-Token'), 'brave-key-123');
    assert.ok(req.url.includes('/res/v1/web/search'));
    const qParam = req.url.split('?')[1]!.split('&').find((p) => p.startsWith('q='))!;
    assert.ok(qParam.endsWith('typescript+tutorial') || qParam.endsWith('typescript%20tutorial'));
    return jsonResponse({
      web: {
        results: [
          { title: 'TypeScript Tutorial', url: 'https://example.com/ts', description: 'Learn TypeScript' },
          { title: 'TS Handbook', url: 'https://example.com/ts-handbook', description: 'Official handbook' },
        ],
      },
    });
  });
  try {
    const provider = new (await import('../../src/tools/web-search.ts')).BraveSearchProvider('brave-key-123');
    const entries = await provider.search({ query: 'typescript tutorial' }, new AbortController().signal);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].title, 'TypeScript Tutorial');
    assert.equal(entries[0].url, 'https://example.com/ts');
    assert.equal(entries[0].snippet, 'Learn TypeScript');
    assert.equal(entries[1].title, 'TS Handbook');
  } finally {
    remove();
  }
});

test('Brave: non-200 throws error carrying status', async () => {
  const remove = installFetchStub(async () => {
    return new Response(JSON.stringify({ error: 'rate limited' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  try {
    const provider = new (await import('../../src/tools/web-search.ts')).BraveSearchProvider('brave-key-123');
    await assert.rejects(
      provider.search({ query: 'x' }, new AbortController().signal),
      (err: Error) => err.message.startsWith('BRAVE_SEARCH_ERROR: HTTP 429'),
    );
  } finally {
    remove();
  }
});

// ---------------------------------------------------------------------------
// Tavily provider
// ---------------------------------------------------------------------------

test('Tavily: parses JSON results into search entries', async () => {
  const remove = installFetchStub((req) => {
    assert.ok(req.url.includes('api.tavily.com/search'));
    return jsonResponse({
      results: [
        { title: 'Tavily Result', url: 'https://tavily.com/1', content: 'Tavily content here', score: 0.95 },
        { title: 'Second Result', url: 'https://tavily.com/2', content: 'Second content here', score: 0.85 },
      ],
    });
  });
  try {
    const provider = new (await import('../../src/tools/web-search.ts')).TavilySearchProvider('tavily-key-456');
    const entries = await provider.search({ query: 'web search api' }, new AbortController().signal);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].title, 'Tavily Result');
    assert.equal(entries[0].url, 'https://tavily.com/1');
    assert.equal(entries[0].snippet, 'Tavily content here');
    assert.equal(entries[1].title, 'Second Result');
  } finally {
    remove();
  }
});

test('Tavily: sends api_key in POST body', async () => {
  let capturedBody: unknown = null;
  const remove = installFetchStub(async (req) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.get('Content-Type'), 'application/json');
    capturedBody = await req.json();
    return jsonResponse({ results: [] });
  });
  try {
    const provider = new (await import('../../src/tools/web-search.ts')).TavilySearchProvider('tavily-key-456');
    await provider.search({ query: 'q', maxResults: 3 }, new AbortController().signal);
    assert.equal((capturedBody as { api_key?: string }).api_key, 'tavily-key-456');
    assert.equal((capturedBody as { query?: string }).query, 'q');
    assert.equal((capturedBody as { max_results?: number }).max_results, 3);
  } finally {
    remove();
  }
});

// ---------------------------------------------------------------------------
// DuckDuckGo fallback
// ---------------------------------------------------------------------------

test('DuckDuckGo: parses HTML result blocks into search entries', async () => {
  const html = `
<html><body>
  <div class="result">
    <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage1">Duck Result One</a>
    <a class="result__snippet" href="https://example.com/page1">This is snippet one from duck.</a>
  </div>
  <div class="result">
    <a class="result__a" href="https://example.com/page2">Duck Result Two</a>
    <a class="result__snippet" href="https://example.com/page2">This is snippet two from duck.</a>
  </div>
</body></html>
`;
  const remove = installFetchStub(async () => htmlResponse(html));
  try {
    const provider = new (await import('../../src/tools/web-search.ts')).DuckDuckGoFallbackProvider();
    const entries = await provider.search({ query: 'duck duck go' }, new AbortController().signal);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].title, 'Duck Result One');
    assert.equal(entries[0].url, 'https://example.com/page1');
    assert.equal(entries[0].snippet, 'This is snippet one from duck.');
    assert.equal(entries[1].title, 'Duck Result Two');
    assert.equal(entries[1].url, 'https://example.com/page2');
  } finally {
    remove();
  }
});

test('DuckDuckGo: non-200 throws error carrying status', async () => {
  const remove = installFetchStub(async () => new Response('blocked', { status: 403 }));
  try {
    const provider = new (await import('../../src/tools/web-search.ts')).DuckDuckGoFallbackProvider();
    await assert.rejects(
      provider.search({ query: 'x' }, new AbortController().signal),
      (err: Error) => err.message.startsWith('DUCKDUCKGO_ERROR: HTTP 403'),
    );
  } finally {
    remove();
  }
});

// ---------------------------------------------------------------------------
// WebSearchTool.execute
// ---------------------------------------------------------------------------

test('WebSearchTool: defaults to DuckDuckGo when no API key configured', async () => {
  const remove = installFetchStub(async () => htmlResponse('<html><body></body></html>'));
  try {
    const tool = new WebSearchTool({});
    const result = await tool.execute({ query: 'test query' });
    assert.equal(result.ok, true);
    assert.ok(Array.isArray(result.entries));
  } finally {
    remove();
  }
});

test('WebSearchTool: uses Brave when braveApiKey configured', async () => {
  let braveUsed = false;
  const remove = installFetchStub(async (req) => {
    if (req.headers.get('X-Subscription-Token') === 'brave-key') braveUsed = true;
    return jsonResponse({ web: { results: [] } });
  });
  try {
    const tool = new WebSearchTool({ braveApiKey: 'brave-key' });
    await tool.execute({ query: 'test' });
    assert.ok(braveUsed, 'Brave provider should be selected when braveApiKey is set');
  } finally {
    remove();
  }
});

test('WebSearchTool: uses Tavily when tavilyApiKey configured (no brave key)', async () => {
  let tavilyUsed = false;
  const remove = installFetchStub(async (req) => {
    const body = await req.json();
    if ((body as { api_key?: string }).api_key === 'tavily-key') tavilyUsed = true;
    return jsonResponse({ results: [] });
  });
  try {
    const tool = new WebSearchTool({ tavilyApiKey: 'tavily-key' });
    await tool.execute({ query: 'test' });
    assert.ok(tavilyUsed, 'Tavily provider should be selected when tavilyApiKey is set');
  } finally {
    remove();
  }
});

test('WebSearchTool: Brave takes precedence over Tavily when both keys present', async () => {
  let braveUsed = false;
  const remove = installFetchStub(async (req) => {
    if (req.headers.get('X-Subscription-Token') === 'brave-key') braveUsed = true;
    return jsonResponse({ web: { results: [] } });
  });
  try {
    const tool = new WebSearchTool({ braveApiKey: 'brave-key', tavilyApiKey: 'tavily-key' });
    await tool.execute({ query: 'test' });
    assert.ok(braveUsed, 'Brave should take precedence over Tavily');
  } finally {
    remove();
  }
});

test('WebSearchTool: empty query returns error without calling provider', async () => {
  let called = false;
  const remove = installFetchStub(async () => {
    called = true;
    return jsonResponse({ web: { results: [] } });
  });
  try {
    const tool = new WebSearchTool({});
    const result = await tool.execute({ query: '' });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'WEB_SEARCH_EMPTY_QUERY');
    assert.equal(called, false);

    const result2 = await tool.execute({ query: '   ' });
    assert.equal(result2.ok, false);
    assert.equal(result2.error, 'WEB_SEARCH_EMPTY_QUERY');
    assert.equal(called, false);
  } finally {
    remove();
  }
});

test('WebSearchTool: caps results to 5 items', async () => {
  const html = Array.from({ length: 8 }, (_, i) => `
    <div class="result">
      <a class="result__a" href="https://example.com/p${i}">Result ${i}</a>
      <a class="result__snippet" href="https://example.com/p${i}">Snippet ${i}</a>
    </div>
  `).join('');
  const remove = installFetchStub(async () => htmlResponse(`<html><body>${html}</body></html>`));
  try {
    const tool = new WebSearchTool({});
    const result = await tool.execute({ query: 'test', maxResults: 20 });
    assert.equal(result.ok, true);
    assert.equal(result.entries!.length, 5);
  } finally {
    remove();
  }
});

test('WebSearchTool: caps total output characters to 4000', async () => {
  const longSnippet = 'x'.repeat(5000);
  const html = `
    <div class="result">
      <a class="result__a" href="https://example.com/long">Long Result</a>
      <a class="result__snippet" href="https://example.com/long">${longSnippet}</a>
    </div>
  `;
  const remove = installFetchStub(async () => htmlResponse(`<html><body>${html}</body></html>`));
  try {
    const tool = new WebSearchTool({});
    const result = await tool.execute({ query: 'test' });
    assert.equal(result.ok, true);
    assert.ok(result.entries!.length >= 1);
    const totalChars = result.entries!.reduce((sum, e) => sum + e.title.length + e.url.length + e.snippet.length, 0);
    assert.ok(totalChars <= 4000, `total chars ${totalChars} should be <= 4000`);
  } finally {
    remove();
  }
});

test('WebSearchTool: formats results as markdown', async () => {
  const remove = installFetchStub(async () =>
    htmlResponse(`
      <html><body>
        <div class="result">
          <a class="result__a" href="https://example.com/md">Markdown Title</a>
          <a class="result__snippet" href="https://example.com/md">Markdown snippet text.</a>
        </div>
      </body></html>
    `),
  );
  try {
    const tool = new WebSearchTool({});
    const result = await tool.execute({ query: 'test' });
    assert.equal(result.ok, true);
    assert.ok(result.formatted!.includes('[Markdown Title](https://example.com/md)'));
    assert.ok(result.formatted!.includes('Markdown snippet text.'));
  } finally {
    remove();
  }
});

test('WebSearchTool: timeout/abort returns WEB_SEARCH_TIMEOUT', async () => {
  const remove = installFetchStub(async () => {
    await new Promise((_, reject) =>
      setTimeout(() => reject(new DOMException('The user aborted a request.', 'AbortError')), 10),
    );
    return new Response('never');
  });
  try {
    const tool = new WebSearchTool({});
    const result = await tool.execute({ query: 'test' });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'WEB_SEARCH_TIMEOUT');
  } finally {
    remove();
  }
});

test('WebSearchTool: network failure returns structured error, does not throw', async () => {
  const remove = installFetchStub(async () => {
    throw new TypeError('Failed to fetch');
  });
  try {
    const tool = new WebSearchTool({});
    const result = await tool.execute({ query: 'test' });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'Failed to fetch');
  } finally {
    remove();
  }
});

// ---------------------------------------------------------------------------
// isToolSideEffecting
// ---------------------------------------------------------------------------

test('isToolSideEffecting: web_search returns false (read-only)', () => {
  assert.equal(isToolSideEffecting('web_search'), false);
});

// ---------------------------------------------------------------------------
// ToolGateway discovery via McpManager bundled server
// ---------------------------------------------------------------------------

test('ToolGateway: searchTools discovers web_search from bundled server', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-ws', 'WS Project', ?)`, Date.now());
    const agentId = 'agent-ws-1';
    db.run(
      `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
       VALUES (?, 'proj-ws', 'WS Agent', 'Desc', 'instructions', ?, ?)`,
      agentId, Date.now(), Date.now(),
    );

    const mcpManager = new McpManager(db, {
      setSecret: () => {},
      getSecret: () => undefined,
      hasSecret: () => false,
      deleteSecret: () => {},
    } as unknown as { setSecret: (n: string, v: string) => void; getSecret: (n: string) => string | undefined; hasSecret: (n: string) => boolean; deleteSecret: (n: string) => void });

    const s = mcpManager.upsertServer({ name: 'web-search', kind: 'bundled', enabled: true });
    mcpManager.registerBundledServer('web-search', [
      { name: 'web_search', description: 'Search the web', inputSchema: { type: 'object' } },
    ], async () => ({ entries: [], formatted: '', ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);

    const usageManager = new UsageManager(db);
    const gateway = new ToolGateway({ db, mcpManager, usageManager });

    const result = await gateway.searchTools(agentId, 'web_search');
    assert.ok(result.tools.some((t) => t.name === 'web_search'), 'web_search should be discoverable');
    const tool = result.tools.find((t) => t.name === 'web_search')!;
    assert.equal(tool.description, 'Search the web');
  } finally {
    cleanup();
  }
});

test('DuckDuckGo redirect links are unwrapped to the real page, including protocol-relative ones', async () => {
  const { cleanDuckDuckGoRedirectUrl } = await import('../../src/tools/web-search.ts');
  assert.equal(cleanDuckDuckGoRedirectUrl('//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen%2Fdownload&amp;rut=abc'), 'https://nodejs.org/en/download');
  assert.equal(cleanDuckDuckGoRedirectUrl('https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%2520b'), 'https://example.com/a%20b', 'decoded once, not twice');
  assert.equal(cleanDuckDuckGoRedirectUrl('//duckduckgo.com/l/?uddg=javascript%3Aalert(1)'), 'https://duckduckgo.com/l/?uddg=javascript%3Aalert(1)', 'never a non-http target');
  assert.equal(cleanDuckDuckGoRedirectUrl('https://example.com/x'), 'https://example.com/x');
});
