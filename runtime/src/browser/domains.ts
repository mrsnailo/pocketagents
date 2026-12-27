import type { PageState, TreeNode } from './snapshot-view.js';

export interface Element {
  ref: string;
  role: string;
  name: string;
  type?: string;
  value?: string;
  checked?: boolean;
  selected?: boolean;
  disabled?: boolean;
  readonly?: boolean;
  sensitive?: boolean;
  commit?: boolean;
  /** Links: where it goes. */
  href?: string;
  rect?: { x: number; y: number; width: number; height: number };
}

/** One hidden part of the page, under the last heading shown before it. */
export interface CollapsedText {
  h?: string;
  t: string;
}

export interface SnapshotJson {
  id: string;
  source: string;
  url: string;
  title: string;
  text: string;
  elements: Element[];
  authWall: boolean;
  frames?: { url: string; crossOrigin: boolean }[];
  /** Device id of this snapshot (`id` is the same value once the runtime has normalised it). */
  snapshotId?: string;
  /** The page in document order; rendered, scoped, searched and diffed by `snapshot-view.ts`. */
  tree?: TreeNode[];
  /** Scroll position and open dialogs. */
  page?: PageState;
  notices?: string[];
  truncated?: { elements?: number; tree?: boolean };
  /** Text the page holds but does not show (collapsed sections, closed details); searched by browser_find. */
  collapsed?: CollapsedText[];
  tabId?: string | null;
  tabCount?: number;
}

export interface DomainScope {
  ok: boolean;
  domains?: string[];
  error?: string;
}

const BARE_PUBLIC_SUFFIXES = new Set([
  'com', 'net', 'org', 'io', 'co', 'uk', 'co.uk', 'app', 'dev', 'gov', 'edu',
]);

export function resolveDomains(url: string, domains?: string[]): DomainScope {
  let host: string;
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase();
  } catch {
    return { ok: false, error: 'URL_INVALID' };
  }

  if (domains && domains.length > 0) {
    const normalized = domains.map((d) => d.toLowerCase().trim()).filter((d) => d.length > 0);
    if (normalized.length === 0) {
      return { ok: false, error: 'INVALID_ARGUMENTS' };
    }
    if (normalized.length > 10) {
      return { ok: false, error: 'INVALID_ARGUMENTS' };
    }
    for (const d of normalized) {
      if (BARE_PUBLIC_SUFFIXES.has(d)) {
        return { ok: false, error: 'INVALID_ARGUMENTS' };
      }
    }
    return { ok: true, domains: normalized };
  }

  const wwwRemoved = host.replace(/^www\./, '');
  return { ok: true, domains: [wwwRemoved] };
}

export function hostMatchesDomains(host: string, domains: string[]): boolean {
  const h = host.toLowerCase();
  for (const d of domains) {
    const domain = d.toLowerCase();
    if (h === domain || h.endsWith('.' + domain)) return true;
  }
  return false;
}

export function validateUrlPolicy(url: string, allowedDomains: string[]): { ok: boolean; error?: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: 'URL_INVALID' };
  }

  const protocol = parsed.protocol;
  if (protocol !== 'https:' && protocol !== 'http:') {
    return { ok: false, error: 'SCHEME_BLOCKED' };
  }

  if (protocol === 'http:') {
    return { ok: false, error: 'HTTP_BLOCKED' };
  }

  if (!hostMatchesDomains(parsed.hostname, allowedDomains)) {
    return { ok: false, error: 'OUT_OF_SCOPE' };
  }

  return { ok: true };
}

export function extractRegistrableDomain(host: string): string {
  const parts = host.toLowerCase().split('.');
  if (parts.length <= 1) return host;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (BARE_PUBLIC_SUFFIXES.has(last) || BARE_PUBLIC_SUFFIXES.has(`${secondLast}.${last}`)) {
    if (parts.length >= 3) return parts.slice(-3).join('.');
    return host;
  }
  return parts.slice(-2).join('.');
}