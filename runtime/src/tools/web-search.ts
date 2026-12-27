// Built-in `web_search` tool with pluggable providers: Brave Search, Tavily/Exa,
// and a zero-key DuckDuckGo HTML fallback. Read-only (no approval gate).
//
// Results are capped to 5 items and 4,000 total characters. Default timeout is
// 8s via AbortController. All HTTP calls use native Node 24 `fetch`.

export interface SearchResultEntry {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchArgs {
  query: string;
  maxResults?: number;
}

export interface WebSearchResult {
  ok: boolean;
  entries?: SearchResultEntry[];
  formatted?: string;
  error?: string;
}

export interface WebSearchProvider {
  search(args: WebSearchArgs, signal: AbortSignal): Promise<SearchResultEntry[]>;
}

export interface WebSearchConfig {
  braveApiKey?: string;
  tavilyApiKey?: string;
}

const MAX_RESULTS = 5;
const MAX_TOTAL_CHARS = 4000;
const SNIPPET_TRUNCATE_LIMIT = 500;
const DEFAULT_TIMEOUT_MS = 8000;

function effectiveMaxResults(args: WebSearchArgs): number {
  return Math.min(args.maxResults ?? MAX_RESULTS, MAX_RESULTS);
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) + '...' : value;
}

function formatMarkdown(entries: SearchResultEntry[]): string {
  return entries
    .map(
      (e, i) =>
        `${i + 1}. [${truncate(e.title, 120)}](${e.url})\n${truncate(e.snippet, 300)}`,
    )
    .join('\n\n');
}

function capByChars(entries: SearchResultEntry[]): SearchResultEntry[] {
  const limited: SearchResultEntry[] = [];
  let total = 0;
  for (const e of entries) {
    const len = e.title.length + e.url.length + e.snippet.length;
    if (total + len > MAX_TOTAL_CHARS) break;
    limited.push(e);
    total += len;
  }
  return limited;
}

// ---------------------------------------------------------------------------
// Brave Search provider
// ---------------------------------------------------------------------------

interface BraveWebResponse {
  web?: {
    results?: Array<{
      title?: string;
      url?: string;
      description?: string;
      age?: string;
      page_age?: string;
      language?: string;
    }>;
  };
}

export class BraveSearchProvider implements WebSearchProvider {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    if (!apiKey || apiKey.trim().length === 0) {
      throw new Error('BRAVE_API_KEY_REQUIRED');
    }
    this.apiKey = apiKey;
  }

  async search(args: WebSearchArgs, signal: AbortSignal): Promise<SearchResultEntry[]> {
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    url.searchParams.set('q', args.query);
    url.searchParams.set('count', String(effectiveMaxResults(args)));
    url.searchParams.set('search_lang', 'en');
    url.searchParams.set('safesearch', 'moderate');

    const res = await fetch(url.toString(), {
      signal,
      headers: {
        'X-Subscription-Token': this.apiKey,
        Accept: 'application/json',
      },
    });

    if (!res.ok) {
      throw new Error(`BRAVE_SEARCH_ERROR: HTTP ${res.status}`);
    }

    const data = (await res.json()) as BraveWebResponse;
    const results: SearchResultEntry[] = [];
    const items = data.web?.results ?? [];
    const limit = effectiveMaxResults(args);
    for (const item of items) {
      if (results.length >= limit) break;
      const title = (item.title ?? '').trim();
      const url = (item.url ?? '').trim();
      const snippet = (item.description ?? '').trim();
      if (!title || !url) continue;
      results.push({ title, url, snippet: truncate(snippet, SNIPPET_TRUNCATE_LIMIT) });
    }
    return results;
  }
}

// ---------------------------------------------------------------------------
// Tavily / Exa-compatible provider
// ---------------------------------------------------------------------------

interface TavilySearchResponse {
  results?: Array<{
    title?: string;
    url?: string;
    content?: string;
    score?: number;
  }>;
  answer?: string;
}

export class TavilySearchProvider implements WebSearchProvider {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    if (!apiKey || apiKey.trim().length === 0) {
      throw new Error('TAVILY_API_KEY_REQUIRED');
    }
    this.apiKey = apiKey;
  }

  async search(args: WebSearchArgs, signal: AbortSignal): Promise<SearchResultEntry[]> {
    const body = JSON.stringify({
      api_key: this.apiKey,
      query: args.query,
      search_depth: 'basic',
      include_answer: false,
      include_images: false,
      include_raw_content: false,
      max_results: effectiveMaxResults(args),
    });

    const res = await fetch('https://api.tavily.com/search', {
      signal,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body,
    });

    if (!res.ok) {
      throw new Error(`TAVILY_SEARCH_ERROR: HTTP ${res.status}`);
    }

    const data = (await res.json()) as TavilySearchResponse;
    const results: SearchResultEntry[] = [];
    const items = data.results ?? [];
    const limit = effectiveMaxResults(args);
    for (const item of items) {
      if (results.length >= limit) break;
      const title = (item.title ?? '').trim();
      const url = (item.url ?? '').trim();
      const snippet = (item.content ?? '').trim();
      if (!title || !url) continue;
      results.push({ title, url, snippet: truncate(snippet, SNIPPET_TRUNCATE_LIMIT) });
    }
    return results;
  }
}

// ---------------------------------------------------------------------------
// DuckDuckGo HTML fallback (zero-key)
// ---------------------------------------------------------------------------

export class DuckDuckGoFallbackProvider implements WebSearchProvider {

  async search(args: WebSearchArgs, signal: AbortSignal): Promise<SearchResultEntry[]> {
    const url = new URL('https://duckduckgo.com/html/');
    url.searchParams.set('q', args.query);

    const res = await fetch(url.toString(), {
      signal,
      headers: {
        Accept: 'text/html',
        'User-Agent': 'PocketAgents/1.0',
      },
    });

    if (!res.ok) {
      throw new Error(`DUCKDUCKGO_ERROR: HTTP ${res.status}`);
    }

    const html = await res.text();
    return parseDuckDuckGoHtml(html, effectiveMaxResults(args));
  }
}

function parseDuckDuckGoHtml(html: string, limit: number): SearchResultEntry[] {
  const results: SearchResultEntry[] = [];

  // DuckDuckGo HTML result blocks: <a class="result__a" href="...">Title</a>
  // followed by snippet in <a class="result__snippet"> or <div class="result__snippet">
  const linkRegex = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(html)) !== null && results.length < limit) {
    const rawUrl = match[1];
    const rawTitle = match[2];
    const title = stripTags(rawTitle).trim();
    const url = cleanDuckDuckGoRedirectUrl(rawUrl);
    if (!title || !url) continue;

    // Find the nearest snippet after this link
    const after = html.slice(match.index);
    const snippetMatch = after.match(
      /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
    );
    let snippet = '';
    if (snippetMatch) {
      snippet = stripTags(snippetMatch[1] ?? snippetMatch[2] ?? '').trim();
    }

    results.push({ title, url, snippet: truncate(snippet, SNIPPET_TRUNCATE_LIMIT) });
  }

  return results;
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
}

export function cleanDuckDuckGoRedirectUrl(url: string): string {
  // DuckDuckGo wraps links as //duckduckgo.com/l/?uddg=<encoded target>&rut=... (often protocol-relative,
  // and with &amp; still HTML-escaped). searchParams.get already decodes the target once.
  try {
    const u = new URL(url.replace(/&amp;/g, '&'), 'https://duckduckgo.com');
    const target = u.hostname.endsWith('duckduckgo.com') ? u.searchParams.get('uddg') : null;
    if (target && /^https?:\/\//i.test(target)) return target;
    return url.startsWith('//') ? `https:${url}` : url;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// WebSearchTool — MCP-registered tool
// ---------------------------------------------------------------------------

export class WebSearchTool {
  readonly definition = {
    name: 'web_search',
    description: 'Search the web for information. Returns titles, URLs, and snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        maxResults: { type: 'number', description: 'Maximum number of results (1-5)', minimum: 1, maximum: 5 },
      },
      required: ['query'],
      additionalProperties: false,
    } as const,
  };

  private readonly config: WebSearchConfig;

  constructor(config: WebSearchConfig = {}) {
    this.config = config;
  }

  private selectProvider(): WebSearchProvider {
    if (this.config.braveApiKey) return new BraveSearchProvider(this.config.braveApiKey);
    if (this.config.tavilyApiKey) return new TavilySearchProvider(this.config.tavilyApiKey);
    return new DuckDuckGoFallbackProvider();
  }

  async execute(args: WebSearchArgs): Promise<WebSearchResult> {
    if (!args.query || args.query.trim().length === 0) {
      return { ok: false, error: 'WEB_SEARCH_EMPTY_QUERY' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

    try {
      const provider = this.selectProvider();
      const entries = await provider.search({ query: args.query.trim(), maxResults: effectiveMaxResults(args) }, controller.signal);
      clearTimeout(timer);
      const capped = capByChars(entries.slice(0, MAX_RESULTS));
      return {
        ok: true,
        entries: capped,
        formatted: formatMarkdown(capped),
      };
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof Error && e.name === 'AbortError') {
        return { ok: false, error: 'WEB_SEARCH_TIMEOUT' };
      }
      return {
        ok: false,
        error: e instanceof Error ? e.message : 'WEB_SEARCH_ERROR',
      };
    }
  }
}

export const webSearchTool = new WebSearchTool();
