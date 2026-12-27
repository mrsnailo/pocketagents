/**
 * GitHub repository listing for the Add project picker (`github.repos.list`).
 *
 * Uses the signed-in account's token (held in runtime memory, delivered from the
 * Keystore by G1) only for api.github.com. Without an account the caller gets
 * NO_GITHUB_ACCOUNT and the app falls back to URL entry.
 */

export const GITHUB_ACCOUNT_REF = 'git:github.com';
const API = 'https://api.github.com';
const TIMEOUT_MS = 15_000;
const MAX_REPOS = 100;

export interface GithubRepoSummary {
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
  description: string | null;
  updatedAt: string | null;
  /** HTTPS clone URL (`https://github.com/<owner>/<name>.git`). */
  cloneUrl: string;
}

/** One page of `listReposPage` (agent `github_repo_list`). */
export interface GithubRepoPage {
  page: number;
  perPage: number;
  /** Matching repositories beyond this page exist. */
  hasMore: boolean;
  /** Repositories the account can access in total (before the query filter). */
  total: number;
  repos: GithubRepoSummary[];
  /** The token is a GitHub App token and the app is installed on no repository. */
  emptyReason?: 'NO_APP_REPOS';
}

export interface GithubReposResult {
  ok: boolean;
  repos?: GithubRepoSummary[];
  /** Account used (for the follow-up clone's accountRef). */
  accountRef?: string;
  reason?: string;
  /** Set to 'NO_APP_REPOS' when a GitHub App token is connected but has no repositories accessible. */
  emptyReason?: 'NO_APP_REPOS';
}

export interface GithubClientOptions {
  /** Access token for an account ref, or undefined when not signed in. */
  token: (accountRef: string) => Promise<string | undefined> | string | undefined;
  fetchImpl?: typeof fetch;
}

interface RawRepo {
  name?: unknown;
  full_name?: unknown;
  private?: unknown;
  default_branch?: unknown;
  description?: unknown;
  updated_at?: unknown;
  clone_url?: unknown;
  owner?: { login?: unknown };
}

function toSummary(raw: RawRepo): GithubRepoSummary | null {
  const owner = typeof raw.owner?.login === 'string' ? raw.owner.login : '';
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!owner || !name) return null;
  return {
    owner,
    name,
    fullName: typeof raw.full_name === 'string' ? raw.full_name : `${owner}/${name}`,
    private: raw.private === true,
    defaultBranch: typeof raw.default_branch === 'string' ? raw.default_branch : null,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 200) : null,
    updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : null,
    cloneUrl: typeof raw.clone_url === 'string' && raw.clone_url.startsWith('https://') ? raw.clone_url : `https://github.com/${owner}/${name}.git`,
  };
}

/** Pages of /user/repos read for the agent listing (100 each: at most 1000 repositories). */
const MAX_USER_REPO_PAGES = 10;
const REPO_CACHE_MS = 60_000;

/**
 * Extract an access token from what G1 hands the runtime under `git:<host>`: either the
 * raw token or a JSON document carrying it (`accessToken` / `access_token` / `token`).
 */
export function accessTokenFromSecret(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return trimmed || undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    for (const key of ['accessToken', 'access_token', 'token', 'password']) {
      if (typeof parsed[key] === 'string' && parsed[key]) return parsed[key] as string;
    }
  } catch {
    /* not JSON */
  }
  return undefined;
}

export class GithubClient {
  constructor(private readonly options: GithubClientOptions) {}

  /** Repositories the account can access, most recently updated first, filtered by `query`. */
  async listRepos(query: string): Promise<GithubReposResult> {
    let token: string | undefined;
    try {
      token = await this.options.token(GITHUB_ACCOUNT_REF);
    } catch {
      token = undefined;
    }
    if (!token) return { ok: false, reason: 'NO_GITHUB_ACCOUNT' };
    const q = query.trim().toLowerCase().slice(0, 100);
    try {
      const collected = await this.collectRepos(token, 1);
      let repos = collected.repos;
      const totalFoundBeforeFilter = repos.length;

      if (q) repos = repos.filter((r) => r.fullName.toLowerCase().includes(q) || (r.description ?? '').toLowerCase().includes(q));
      // An exact owner/repo the list does not contain (e.g. a public repo of someone else).
      const exact = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(query.trim());
      if (exact && !repos.some((r) => r.fullName.toLowerCase() === q)) {
        try {
          const one = toSummary((await this.get(`/repos/${exact[1]}/${exact[2]}`, token)) as RawRepo);
          if (one) repos.unshift(one);
        } catch {
          /* not found / no access: just not listed */
        }
      }

      const result: GithubReposResult = { ok: true, repos: repos.slice(0, MAX_REPOS), accountRef: GITHUB_ACCOUNT_REF };
      if (collected.isAppToken && totalFoundBeforeFilter === 0) {
        result.emptyReason = 'NO_APP_REPOS';
      }
      return result;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, reason: message.split(token).join('***') };
    }
  }

  private repoCache: { token: string; at: number; repos: GithubRepoSummary[]; isAppToken: boolean } | null = null;

  /**
   * Repositories the signed-in account can access, one page at a time (agent
   * `github_repo_list`). `query` filters by owner/name or description. The full list is
   * read once (GitHub App installations, else up to 1000 of /user/repos) and kept for a
   * minute, so paging does not re-read GitHub. Throws NO_GITHUB_ACCOUNT when not signed in.
   */
  async listReposPage(input: { query?: string; page?: number; perPage?: number; accountRef?: string; signal?: AbortSignal }): Promise<GithubRepoPage> {
    const token = await this.requireToken(input.accountRef);
    const perPage = Math.min(Math.max(Math.trunc(input.perPage ?? 30), 1), 100);
    const page = Math.max(Math.trunc(input.page ?? 1), 1);
    const now = Date.now();
    let cached = this.repoCache && this.repoCache.token === token && now - this.repoCache.at < REPO_CACHE_MS ? this.repoCache : null;
    if (!cached) {
      const collected = await this.collectRepos(token, MAX_USER_REPO_PAGES, input.signal);
      cached = { token, at: now, ...collected };
      this.repoCache = cached;
    }
    const q = (input.query ?? '').trim().toLowerCase().slice(0, 100);
    const matching = q
      ? cached.repos.filter((r) => r.fullName.toLowerCase().includes(q) || (r.description ?? '').toLowerCase().includes(q))
      : cached.repos;
    const start = (page - 1) * perPage;
    return {
      page,
      perPage,
      hasMore: matching.length > start + perPage,
      total: cached.repos.length,
      repos: matching.slice(start, start + perPage),
      ...(cached.isAppToken && cached.repos.length === 0 ? { emptyReason: 'NO_APP_REPOS' as const } : {}),
    };
  }

  /**
   * Every repository the token can access, most recently updated first. GitHub App user
   * tokens list each installation's repositories; other tokens read /user/repos
   * (`userPages` pages of 100).
   */
  private async collectRepos(token: string, userPages: number, signal?: AbortSignal): Promise<{ repos: GithubRepoSummary[]; isAppToken: boolean }> {
    let repos: GithubRepoSummary[] = [];
    let isAppToken = false;

    // Check if this is a GitHub App user-to-server token by querying /user/installations
    try {
      const instData = await this.get('/user/installations?per_page=100', token, signal) as {
        total_count?: unknown;
        installations?: Array<{ id?: unknown }>;
      };
      if (instData && Array.isArray(instData.installations)) {
        isAppToken = true;
        const seen = new Set<string>();
        for (const inst of instData.installations) {
          const instId = typeof inst.id === 'number' ? inst.id : null;
          if (instId === null) continue;
          let page = 1;
          while (page <= 10) {
            const res = await this.get(`/user/installations/${instId}/repositories?per_page=100&page=${page}`, token, signal) as {
              total_count?: unknown;
              repositories?: RawRepo[];
            };
            const batch = (Array.isArray(res?.repositories) ? res.repositories : []).map(toSummary).filter((r): r is GithubRepoSummary => r !== null);
            if (batch.length === 0) break;
            for (const r of batch) {
              const key = r.fullName.toLowerCase();
              if (!seen.has(key)) {
                seen.add(key);
                repos.push(r);
              }
            }
            if (batch.length < 100) break;
            page++;
          }
        }
        // Sort by updatedAt descending
        repos.sort((a, b) => {
          const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
          const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
          return tb - ta;
        });
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      // Not a GitHub App installation or /user/installations failed (e.g. PAT) -> fallback to /user/repos
      isAppToken = false;
    }

    if (!isAppToken) {
      repos = [];
      for (let page = 1; page <= userPages; page++) {
        const list = await this.get(`/user/repos?per_page=${MAX_REPOS}&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`, token, signal);
        const batch = (Array.isArray(list) ? list : []).map((r) => toSummary(r as RawRepo)).filter((r): r is GithubRepoSummary => r !== null);
        repos.push(...batch);
        if (batch.length < MAX_REPOS) break;
      }
    }
    return { repos, isAppToken };
  }

  // -------------------------------------------------------------------------------
  // Pull requests (G4)
  // -------------------------------------------------------------------------------

  /** Open a pull request `head` → `base`. Returns its number and web URL. */
  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequestSummary> {
    const token = await this.requireToken(input.accountRef);
    const body = {
      title: input.title,
      head: input.head,
      base: input.base,
      ...(input.body ? { body: input.body } : {}),
      ...(input.draft ? { draft: true } : {}),
      maintainer_can_modify: true,
    };
    const created = await this.request('POST', `${repoPath(input.repo)}/pulls`, token, body, input.signal);
    return toPull(created as RawPull) ?? fail('GITHUB_BAD_RESPONSE: pull request response was not understood');
  }

  /** Pull requests of a repository (optionally only those from `head` branch). */
  async listPullRequests(input: { repo: GithubRepoRef; state?: 'open' | 'closed' | 'all'; head?: string; limit?: number; accountRef?: string; signal?: AbortSignal }): Promise<PullRequestSummary[]> {
    const token = await this.requireToken(input.accountRef);
    const state = input.state ?? 'open';
    const perPage = Math.min(Math.max(Math.trunc(input.limit ?? 20), 1), 50);
    const head = input.head ? `&head=${encodeURIComponent(`${input.repo.owner}:${input.head}`)}` : '';
    const list = await this.request('GET', `${repoPath(input.repo)}/pulls?state=${state}&per_page=${perPage}&sort=updated&direction=desc${head}`, token, undefined, input.signal);
    return (Array.isArray(list) ? list : []).map((p) => toPull(p as RawPull)).filter((p): p is PullRequestSummary => p !== null);
  }

  /** One pull request with its checks (check runs + commit statuses) and reviews. */
  async pullRequestStatus(input: { repo: GithubRepoRef; number: number; accountRef?: string; signal?: AbortSignal }): Promise<PullRequestStatus> {
    const token = await this.requireToken(input.accountRef);
    const raw = await this.request('GET', `${repoPath(input.repo)}/pulls/${Math.trunc(input.number)}`, token, undefined, input.signal) as RawPull & {
      mergeable?: unknown; mergeable_state?: unknown; head?: { sha?: unknown; ref?: unknown };
    };
    const pull = toPull(raw) ?? fail('GITHUB_BAD_RESPONSE: pull request response was not understood');
    const sha = typeof raw.head?.sha === 'string' ? raw.head.sha : '';
    const checks: PullRequestCheck[] = [];
    if (/^[0-9a-f]{40}$/.test(sha)) {
      const runs = await this.request('GET', `${repoPath(input.repo)}/commits/${sha}/check-runs?per_page=50`, token, undefined, input.signal).catch(() => null) as { check_runs?: unknown[] } | null;
      for (const run of runs?.check_runs ?? []) {
        const r = run as { name?: unknown; status?: unknown; conclusion?: unknown };
        if (typeof r.name !== 'string') continue;
        checks.push({ name: r.name.slice(0, 100), state: checkState(r.status, r.conclusion) });
      }
      const combined = await this.request('GET', `${repoPath(input.repo)}/commits/${sha}/status`, token, undefined, input.signal).catch(() => null) as { statuses?: unknown[] } | null;
      for (const status of combined?.statuses ?? []) {
        const st = status as { context?: unknown; state?: unknown };
        if (typeof st.context !== 'string') continue;
        checks.push({ name: st.context.slice(0, 100), state: st.state === 'success' ? 'passed' : st.state === 'pending' ? 'pending' : 'failed' });
      }
    }
    const reviewsRaw = await this.request('GET', `${repoPath(input.repo)}/pulls/${pull.number}/reviews?per_page=50`, token, undefined, input.signal).catch(() => []) as unknown[];
    // Latest review per reviewer decides.
    const latest = new Map<string, string>();
    for (const review of Array.isArray(reviewsRaw) ? reviewsRaw : []) {
      const rv = review as { user?: { login?: unknown }; state?: unknown };
      if (typeof rv.user?.login === 'string' && typeof rv.state === 'string' && rv.state !== 'COMMENTED') latest.set(rv.user.login, rv.state.toLowerCase());
    }
    const reviews = [...latest].map(([user, state]) => ({ user, state }));
    const summary = {
      passed: checks.filter((c) => c.state === 'passed').length,
      failed: checks.filter((c) => c.state === 'failed').length,
      pending: checks.filter((c) => c.state === 'pending').length,
    };
    return {
      ...pull,
      headSha: sha || null,
      mergeable: typeof raw.mergeable === 'boolean' ? raw.mergeable : null,
      mergeableState: typeof raw.mergeable_state === 'string' ? raw.mergeable_state : null,
      checks: checks.slice(0, 50),
      checkSummary: summary,
      reviews,
    };
  }

  private async requireToken(accountRef: string | undefined): Promise<string> {
    let token: string | undefined;
    try {
      token = await this.options.token(accountRef ?? GITHUB_ACCOUNT_REF);
    } catch {
      token = undefined;
    }
    if (!token) throw new Error('NO_GITHUB_ACCOUNT: connect GitHub under Settings → Accounts');
    return token;
  }

  private async get(path: string, token: string, signal?: AbortSignal): Promise<unknown> {
    return await this.request('GET', path, token, undefined, signal);
  }

  private async request(method: 'GET' | 'POST', path: string, token: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetchImpl(`${API}${path}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
          'user-agent': 'PocketAgents',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      throw new Error(`GITHUB_NETWORK: ${message.split(token).join('***').slice(0, 200)}`);
    }
    if (response.status === 401) throw new Error('GITHUB_AUTH_FAILED: sign in to GitHub again under Settings → Accounts');
    if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
      throw new Error('GITHUB_RATE_LIMITED: try again shortly');
    }
    if (!response.ok) {
      let detail = '';
      try {
        const parsed = await response.json() as { message?: unknown; errors?: Array<{ message?: unknown; code?: unknown }> };
        const first = Array.isArray(parsed.errors) ? parsed.errors.find((e) => typeof e?.message === 'string')?.message : undefined;
        detail = [typeof parsed.message === 'string' ? parsed.message : '', typeof first === 'string' ? first : ''].filter(Boolean).join(': ');
      } catch {
        /* no JSON body */
      }
      const code = response.status === 403 ? 'GITHUB_FORBIDDEN' : response.status === 404 ? 'GITHUB_NOT_FOUND' : response.status === 422 ? 'GITHUB_VALIDATION_FAILED' : `GITHUB_HTTP_${response.status}`;
      throw new Error(`${code}${detail ? `: ${detail.split(token).join('***').slice(0, 300)}` : ''}`);
    }
    return await response.json();
  }
}

export interface GithubRepoRef {
  owner: string;
  repo: string;
}

export interface CreatePullRequestInput {
  repo: GithubRepoRef;
  head: string;
  base: string;
  title: string;
  body?: string;
  draft?: boolean;
  accountRef?: string;
  signal?: AbortSignal;
}

export interface PullRequestSummary {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  head: string;
  base: string;
  author: string | null;
  updatedAt: string | null;
}

export interface PullRequestCheck {
  name: string;
  state: 'passed' | 'failed' | 'pending' | 'skipped';
}

export interface PullRequestStatus extends PullRequestSummary {
  headSha: string | null;
  mergeable: boolean | null;
  mergeableState: string | null;
  checks: PullRequestCheck[];
  checkSummary: { passed: number; failed: number; pending: number };
  reviews: Array<{ user: string; state: string }>;
}

interface RawPull {
  number?: unknown;
  html_url?: unknown;
  title?: unknown;
  state?: unknown;
  draft?: unknown;
  merged_at?: unknown;
  updated_at?: unknown;
  user?: { login?: unknown };
  head?: { ref?: unknown; sha?: unknown };
  base?: { ref?: unknown };
}

function toPull(raw: RawPull): PullRequestSummary | null {
  if (!raw || typeof raw.number !== 'number' || typeof raw.html_url !== 'string') return null;
  const merged = typeof raw.merged_at === 'string' && raw.merged_at.length > 0;
  return {
    number: raw.number,
    url: raw.html_url,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 300) : '',
    state: merged ? 'merged' : raw.state === 'closed' ? 'closed' : 'open',
    draft: raw.draft === true,
    head: typeof raw.head?.ref === 'string' ? raw.head.ref : '',
    base: typeof raw.base?.ref === 'string' ? raw.base.ref : '',
    author: typeof raw.user?.login === 'string' ? raw.user.login : null,
    updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : null,
  };
}

function checkState(status: unknown, conclusion: unknown): PullRequestCheck['state'] {
  if (status !== 'completed') return 'pending';
  if (conclusion === 'success' || conclusion === 'neutral') return 'passed';
  if (conclusion === 'skipped') return 'skipped';
  return 'failed';
}

function repoPath(repo: GithubRepoRef): string {
  if (!/^[A-Za-z0-9-]{1,39}$/.test(repo.owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(repo.repo) || repo.repo === '.' || repo.repo === '..') {
    throw new Error('GITHUB_REPO_INVALID: not a GitHub owner/repository');
  }
  return `/repos/${repo.owner}/${repo.repo}`;
}

function fail(message: string): never {
  throw new Error(message);
}

/**
 * `owner/repo` of a github.com HTTPS remote (`https://github.com/o/r(.git)`), or null for
 * any other host: PR tools only support GitHub.
 */
export function githubRepoFromRemote(url: string | null | undefined): GithubRepoRef | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '').split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!/^[A-Za-z0-9-]{1,39}$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(repo) || repo === '.' || repo === '..') return null;
  return { owner, repo };
}
