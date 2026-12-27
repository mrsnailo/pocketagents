/**
 * What the model sees of a page. The device measures the page (`pa-snapshot.js`: elements with
 * refs plus a document-order tree); everything here is pure text work on that payload, so it is
 * testable without a browser: rendering, scoping (`from`, `around`, `depth`), search, and the
 * bounded delta an action returns.
 */

export interface ViewElement {
  ref: string;
  role: string;
  name: string;
  value?: string;
  checked?: boolean;
  options?: string[];
  href?: string;
  risk?: string;
  commit?: boolean;
  sensitive?: boolean | string;
  inViewport?: boolean;
}

export interface BlockedElement {
  role: string;
  name: string;
  /** Why a tap cannot reach it: "disabled", "inert", "ignores taps", "covered by dialog "X"". */
  why: string;
  href?: string;
}

/** One node of the device tree; see `pa-snapshot.js` for the shapes. */
export interface TreeNode {
  d: number;
  c?: string;
  n?: string;
  e?: string;
  i?: ViewElement;
  x?: BlockedElement;
  t?: string;
  r?: string[];
  h?: number;
}

export interface PageState {
  scrollY: number;
  viewportHeight: number;
  height: number;
  dialogs?: string[];
}

export interface ViewSnapshot {
  url: string;
  title: string;
  /** Legacy device text (no tree): shown as it is. */
  text?: string;
  elements: ViewElement[];
  tree?: TreeNode[];
  page?: PageState;
  notices?: string[];
  authWall?: boolean;
  truncated?: { elements?: number; tree?: boolean };
  collapsed?: Array<{ h?: string; t: string }>;
  tabId?: string | null;
  tabCount?: number;
}

export interface ViewLine {
  /** 1-based position in the full page; stable across modes and scopes of one snapshot. */
  n: number;
  depth: number;
  kind: 'group' | 'element' | 'blocked' | 'text';
  text: string;
  refs: string[];
  heading?: number;
  /** Identity for diffing: the line without refs, values and the reason it is blocked. */
  key: string;
}

export type SnapshotMode = 'both' | 'interactive' | 'text';

export const SNAPSHOT_DEFAULT_CHARS = 12_000;
/** Above this the turn loop cuts the tool result and the "how to get the rest" notice with it. */
export const SNAPSHOT_MAX_CHARS = 15_000;
export const SNAPSHOT_MIN_CHARS = 1_000;
export const AROUND_LINES = 12;
export const FIND_MAX_MATCHES = 12;
export const FIND_MAX_CHARS = 3_000;
export const FIND_CONTEXT_LINES = 2;
export const DELTA_MAX_LINES = 40;
export const DELTA_MAX_CHARS = 3_000;
/** An action whose changes reach this share of the page returns the page instead of a delta. */
export const DELTA_FULL_SNAPSHOT_RATIO = 0.7;
/** Budget for the page an action result carries (after a navigation or a large change). */
export const ACT_PAGE_CHARS = 6_000;
/** Budget for the page attached to a stale-ref or blocked-tap error. */
export const ERROR_PAGE_CHARS = 4_000;

const REF_RE = /^(f[0-9]+)?e[0-9]{1,5}$/;
const LINE_ANCHOR_RE = /^L([0-9]{1,6})$/i;
const INLINE_REF_RE = /\[((?:f[0-9]+)?e[0-9]{1,5}): ([^\]]*)\]/g;

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A link target as short as it can be said: the path for the page's own site, no long tails. */
export function shortHref(href: string | undefined, pageUrl: string): string {
  if (!href || /^javascript:/i.test(href)) return '';
  try {
    const target = new URL(href);
    const page = new URL(pageUrl);
    if (target.origin === page.origin) return cut(`${target.pathname}${target.search}${target.hash}`, 80);
  } catch {
    /* not a URL: show it as it is */
  }
  return cut(href, 80);
}

function elementAttrs(el: ViewElement, pageUrl: string): string {
  let out = '';
  if (el.value !== undefined && el.value !== '') out += ` value=${JSON.stringify(el.value)}`;
  if (el.checked !== undefined) out += el.checked ? ' (checked)' : ' (unchecked)';
  if (el.options?.length) out += ` options=${JSON.stringify(el.options)}`;
  const href = shortHref(el.href, pageUrl);
  if (href) out += ` -> ${href}`;
  if (el.risk === 'commit' || el.commit) out += ' (commit)';
  if (el.sensitive) out += ' (sensitive)';
  return out;
}

function elementKey(role: string, name: string, href: string | undefined, pageUrl: string): string {
  const target = shortHref(href, pageUrl);
  return `${role} "${name}"${target ? ` -> ${target}` : ''}`;
}

/** `[e12] link "Name" -> /path (commit)` */
export function elementLine(el: ViewElement, pageUrl: string): string {
  return `[${el.ref}] ${el.role} "${el.name}"${elementAttrs(el, pageUrl)}`;
}

function blockedReason(why: string, dialogs: readonly string[]): string {
  const cover = /^covered by (.+)$/.exec(why);
  // The state line names the open dialog once; every line under it only says "covered".
  if (cover && dialogs.includes(cover[1]!)) return 'covered';
  return why;
}

function headingPrefix(level: number | undefined): string {
  return level ? `${'#'.repeat(Math.max(1, Math.min(6, level)))} ` : '';
}

/** The whole page as lines, in document order. */
export function buildLines(snap: ViewSnapshot): ViewLine[] {
  const lines: ViewLine[] = [];
  const add = (line: Omit<ViewLine, 'n'>): void => { lines.push({ ...line, n: lines.length + 1 }); };
  if (!Array.isArray(snap.tree)) {
    // A device that sends no tree: its own rendering, or failing that the element list.
    const legacy = (snap.text ?? '').split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0);
    if (legacy.length > 0) {
      for (const text of legacy) {
        const ref = /^\[((?:f[0-9]+)?e[0-9]{1,5})\] /.exec(text)?.[1];
        add({ depth: 0, kind: ref ? 'element' : 'text', text, refs: ref ? [ref] : [], key: text.replace(/^\[[^\]]+\] /, '') });
      }
      return lines;
    }
    for (const el of snap.elements) {
      add({ depth: 0, kind: 'element', text: elementLine(el, snap.url), refs: [el.ref], key: elementKey(el.role, el.name, el.href, snap.url) });
    }
    return lines;
  }
  const byRef = new Map(snap.elements.map((el) => [el.ref, el]));
  const dialogs = snap.page?.dialogs ?? [];
  for (const node of snap.tree) {
    const depth = Math.max(0, Math.min(12, Number(node.d) || 0));
    const head = headingPrefix(node.h);
    if (typeof node.c === 'string') {
      const text = `${node.c}${node.n ? ` "${node.n}"` : ''}:`;
      add({ depth, kind: 'group', text, refs: [], key: text });
    } else if (typeof node.e === 'string') {
      const el = node.i ?? byRef.get(node.e);
      if (!el) continue;
      add({
        depth, kind: 'element', text: head + elementLine(el, snap.url), refs: [el.ref],
        key: head + elementKey(el.role, el.name, el.href, snap.url), ...(node.h ? { heading: node.h } : {}),
      });
    } else if (node.x) {
      const key = head + elementKey(node.x.role, node.x.name, node.x.href, snap.url);
      add({ depth, kind: 'blocked', text: `${key} (${blockedReason(node.x.why, dialogs)})`, refs: [], key, ...(node.h ? { heading: node.h } : {}) });
    } else if (typeof node.t === 'string' && node.t.length > 0) {
      const text = head + node.t;
      add({
        depth, kind: 'text', text, refs: Array.isArray(node.r) ? node.r.filter((r) => typeof r === 'string') : [],
        key: text.replace(INLINE_REF_RE, '$2'), ...(node.h ? { heading: node.h } : {}),
      });
    }
  }
  return lines;
}

function fmtPages(value: number): string {
  const rounded = Math.max(0, Math.round(value * 10) / 10);
  return rounded === 0 ? '0' : String(rounded);
}

/**
 * One line on where the agent is: tab, scroll position in screens, open dialogs. `named: false`
 * leaves page-authored dialog names out, for text that is not wrapped as untrusted content.
 */
export function stateLine(snap: ViewSnapshot, named = true): string {
  const parts: string[] = [];
  if (typeof snap.tabId === 'string' && typeof snap.tabCount === 'number' && snap.tabCount > 1) {
    parts.push(`tab ${snap.tabId} of ${snap.tabCount}`);
  }
  const page = snap.page;
  if (page && page.viewportHeight > 0) {
    const above = page.scrollY / page.viewportHeight;
    const below = (page.height - page.scrollY - page.viewportHeight) / page.viewportHeight;
    parts.push(above < 0.05 && below < 0.05
      ? 'page fits the screen'
      : `scroll ${fmtPages(above)} pages above, ${fmtPages(below)} below`);
  }
  const dialogs = page?.dialogs ?? [];
  if (dialogs.length > 0) {
    parts.push(named ? `open: ${dialogs.join(', ')}` : `${dialogs.length} dialog${dialogs.length > 1 ? 's' : ''} open`);
  }
  return parts.length ? `State: ${parts.join(' · ')}` : '';
}

/** Refs that exist in `after` but not in `before` (the same document), for the `*` mark. */
export function newRefs(before: ViewSnapshot | null | undefined, after: ViewSnapshot): Set<string> {
  const fresh = new Set<string>();
  if (!before || !sameDocument(before.url, after.url)) return fresh;
  const known = new Set(before.elements.map((el) => el.ref));
  for (const el of after.elements) if (!known.has(el.ref)) fresh.add(el.ref);
  return fresh;
}

function sameDocument(a: string, b: string): boolean {
  return a.split('#')[0] === b.split('#')[0];
}

function markNew(text: string, fresh: ReadonlySet<string> | undefined): string {
  if (!fresh || fresh.size === 0) return text;
  return text.replace(/\[((?:f[0-9]+)?e[0-9]{1,5})(?=[\]:])/g, (whole, ref: string) => (fresh.has(ref) ? `*${whole}` : whole));
}

function renderLine(line: ViewLine, fresh?: ReadonlySet<string>, indent = true): string {
  return `${indent ? '  '.repeat(line.depth) : ''}${markNew(line.text, fresh)}`;
}

/** Narrow the page to what a mode asks for; line numbers stay those of the full page. */
function applyMode(lines: ViewLine[], mode: SnapshotMode, snap: ViewSnapshot): ViewLine[] {
  if (mode === 'both' || !Array.isArray(snap.tree)) return lines;
  const byRef = new Map(snap.elements.map((el) => [el.ref, el]));
  const out: ViewLine[] = [];
  for (const line of lines) {
    if (line.kind === 'group') { out.push(line); continue; }
    if (mode === 'interactive') {
      if (line.kind === 'element' || line.kind === 'blocked') out.push(line);
      else if (line.refs.length > 0) {
        // Running text with links in it: one line per link, with its target.
        for (const ref of line.refs) {
          const el = byRef.get(ref);
          const name = el?.name ?? new RegExp(`\\[${ref}: ([^\\]]*)\\]`).exec(line.text)?.[1] ?? '';
          const text = el ? elementLine(el, snap.url) : `[${ref}] link "${name}"`;
          out.push({ ...line, kind: 'element', text, refs: [ref], heading: undefined });
        }
      } else if (line.heading) out.push(line);
      continue;
    }
    // text: what the page says, without refs and link targets.
    if (line.kind === 'text') out.push({ ...line, text: line.text.replace(INLINE_REF_RE, '$2'), refs: [] });
    else {
      const name = /"((?:[^"\\]|\\.)*)"/.exec(line.text)?.[1] ?? '';
      if (name) out.push({ ...line, kind: 'text', text: headingPrefix(line.heading) + name, refs: [] });
    }
  }
  // A group nothing is left under says nothing.
  return out.filter((line, i) => line.kind !== 'group' || (out[i + 1] !== undefined && out[i + 1]!.depth > line.depth));
}

/** Fold everything nested deeper than `depth` into one marker per run. */
function applyDepth(lines: ViewLine[], depth: number): ViewLine[] {
  const out: ViewLine[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.depth <= depth) { out.push(line); i++; continue; }
    let j = i;
    let refs = 0;
    while (j < lines.length && lines[j]!.depth > depth) { refs += lines[j]!.refs.length; j++; }
    const count = j - i;
    out.push({
      n: line.n, depth: depth + 1, kind: 'text', refs: [], key: '',
      text: `… ${count} line${count === 1 ? '' : 's'}${refs ? `, ${refs} ref${refs === 1 ? '' : 's'}` : ''} (from:"L${line.n}")`,
    });
    i = j;
  }
  return out;
}

export type Anchor = string | number;

/** Index in `lines` of a ref, a line number (`L120` or a number) or the first line containing a text. */
export function resolveAnchor(lines: ViewLine[], anchor: Anchor): number {
  if (typeof anchor === 'number') return Number.isInteger(anchor) ? lines.findIndex((l) => l.n === anchor) : -1;
  const value = anchor.trim();
  if (!value) return -1;
  const numbered = LINE_ANCHOR_RE.exec(value);
  if (numbered) {
    const n = parseInt(numbered[1]!, 10);
    return lines.findIndex((l) => l.n === n);
  }
  if (REF_RE.test(value)) {
    const byRef = lines.findIndex((l) => l.refs.includes(value));
    if (byRef >= 0) return byRef;
  }
  const needle = value.toLowerCase();
  return lines.findIndex((l) => l.text.toLowerCase().includes(needle));
}

export interface RenderOptions {
  mode?: SnapshotMode;
  from?: Anchor;
  around?: Anchor;
  depth?: number;
  maxChars?: number;
  /** The snapshot before this one, to mark what is new with `*`. */
  previous?: ViewSnapshot | null;
}

export interface RenderedSnapshot {
  ok: boolean;
  /** Page content (title, state, lines): untrusted, to be wrapped by the caller. */
  body: string;
  /** Our own notices about what was left out and how to get it. */
  notice: string;
  totalLines: number;
  shownLines: number;
  /** Set when `from`/`around` matched nothing. */
  error?: string;
}

export function clampChars(maxChars: number | undefined, fallback = SNAPSHOT_DEFAULT_CHARS): number {
  const wanted = typeof maxChars === 'number' && Number.isFinite(maxChars) ? Math.floor(maxChars) : fallback;
  return Math.min(Math.max(SNAPSHOT_MIN_CHARS, wanted), SNAPSHOT_MAX_CHARS);
}

function pageHeader(snap: ViewSnapshot): string[] {
  const head = [`Page: ${cut(snap.title || '(no title)', 120)} — ${snap.url}`];
  const state = stateLine(snap);
  if (state) head.push(state);
  if (snap.authWall) head.push('Note: login, one-time code or CAPTCHA detected; owner takeover may be needed.');
  return head;
}

/** Render a page, or the part of it the options ask for, inside a hard size cap. */
export function renderSnapshot(snap: ViewSnapshot, options: RenderOptions = {}): RenderedSnapshot {
  const maxChars = clampChars(options.maxChars);
  const all = buildLines(snap);
  const legacy = !Array.isArray(snap.tree);
  const fresh = newRefs(options.previous, snap);
  const mode: SnapshotMode = options.mode === 'interactive' || options.mode === 'text' ? options.mode : 'both';

  let scoped = all;
  let scopeNote = '';
  const anchor = options.around ?? options.from;
  if (anchor !== undefined && anchor !== '') {
    const at = resolveAnchor(all, anchor);
    if (at < 0) {
      const which = options.around !== undefined ? 'around' : 'from';
      return {
        ok: false, body: '', totalLines: all.length, shownLines: 0,
        notice: '',
        error: `Nothing on the page matches ${which} ${JSON.stringify(anchor)} (give a ref, a line like "L40" or text on the page). The page has ${all.length} lines; browser_find {query} searches it.`,
      };
    }
    if (options.around !== undefined) {
      const start = Math.max(0, at - AROUND_LINES);
      const end = Math.min(all.length, at + AROUND_LINES + 1);
      // The groups the first shown line sits in, so the part reads in context.
      const parents: ViewLine[] = [];
      let level = all[start]!.depth;
      for (let i = start - 1; i >= 0 && level > 0; i--) {
        if (all[i]!.kind === 'group' && all[i]!.depth < level) { parents.unshift(all[i]!); level = all[i]!.depth; }
      }
      scoped = [...parents, ...all.slice(start, end)];
      scopeNote = `Lines L${all[start]!.n}–L${all[end - 1]!.n} of ${all.length}`;
    } else {
      scoped = all.slice(at);
      scopeNote = `From line L${all[at]!.n} of ${all.length}`;
    }
  }

  let lines = applyMode(scoped, mode, snap);
  if (typeof options.depth === 'number' && Number.isFinite(options.depth) && options.depth >= 0) {
    lines = applyDepth(lines, Math.floor(options.depth));
  }

  const head = legacy ? [] : pageHeader(snap);
  if (!legacy && scopeNote) head.push(`${scopeNote}:`);
  const out: string[] = [...head];
  let used = out.join('\n').length;
  const reserve = 220;
  let shown = 0;
  for (const line of lines) {
    const text = renderLine(line, fresh);
    if (used + text.length + 1 > maxChars - reserve && shown > 0) break;
    out.push(text.length > maxChars - reserve ? cut(text, Math.max(200, maxChars - reserve - used)) : text);
    used += text.length + 1;
    shown++;
  }

  const notices: string[] = [];
  if (shown < lines.length) {
    const next = lines[shown]!;
    notices.push(`… ${lines.length - shown} more lines not shown (the page has ${all.length}). Continue: browser_snapshot {from:"L${next.n}"}. Search: browser_find {query}.`);
  }
  if (snap.truncated?.tree) notices.push('The page is too large to read in full: its end is missing here. Scroll down and snapshot again for the rest.');
  const body = out.join('\n');
  // Status banners are part of the tree; say them separately only when this view left them out.
  const missed = (snap.notices ?? []).filter((n) => n && !body.includes(n.slice(0, 60)));
  const withNotices = missed.length ? `${body}\nNotices:\n${missed.map((n) => `! ${n}`).join('\n')}` : body;
  return { ok: true, body: withNotices, notice: notices.join('\n'), totalLines: all.length, shownLines: shown };
}

export interface FindResult {
  matches: number;
  shown: number;
  /** Matches in collapsed or hidden parts of the page (not lines; nothing there can be acted on yet). */
  hidden?: number;
  /** Page content: untrusted, to be wrapped by the caller. */
  body: string;
  notice: string;
}

function excerpt(text: string, needle: string, max = 240): string {
  if (text.length <= max) return text;
  const at = Math.max(0, text.toLowerCase().indexOf(needle));
  const start = Math.max(0, Math.min(at - Math.floor(max / 3), text.length - max));
  return `${start > 0 ? '…' : ''}${text.slice(start, start + max)}${start + max < text.length ? '…' : ''}`;
}

/** Search the page: matching lines with their refs and a little context, inside a hard cap. */
export function findInSnapshot(snap: ViewSnapshot, query: string, previous?: ViewSnapshot | null): FindResult {
  const lines = buildLines(snap);
  const fresh = newRefs(previous, snap);
  const needle = query.trim().toLowerCase();
  const words = needle.split(/\s+/).filter((w) => w.length > 0);
  let hits: number[] = [];
  let firstWord = needle;
  if (needle) {
    lines.forEach((l, i) => { if (l.text.toLowerCase().includes(needle)) hits.push(i); });
    // No line has the phrase: lines that have every word of it.
    if (hits.length === 0 && words.length > 1) {
      lines.forEach((l, i) => {
        const low = l.text.toLowerCase();
        if (words.every((w) => low.includes(w))) hits.push(i);
      });
      firstWord = words[0]!;
    }
  }
  const hidden = findCollapsed(snap, needle, words);
  if (hits.length === 0) {
    if (hidden.matches > 0) {
      return {
        matches: 0, shown: 0, hidden: hidden.matches, body: hidden.body,
        notice: `No shown line contains ${JSON.stringify(query)} (${lines.length} lines searched), but collapsed or hidden parts of the page do (above). ` +
          'Open the section (tap its heading, or browser_act on it) and snapshot again to act on it.',
      };
    }
    return {
      matches: 0, shown: 0, body: '',
      notice: `No line on the page contains ${JSON.stringify(query)} (${lines.length} lines searched, collapsed sections included). Try one distinctive word, or browser_snapshot {depth:1} for the page outline.`,
    };
  }
  const out: string[] = [];
  let used = 0;
  let shown = 0;
  let lastPrinted = -1;
  for (const hit of hits) {
    if (shown >= FIND_MAX_MATCHES) break;
    const start = Math.max(lastPrinted + 1, hit - FIND_CONTEXT_LINES);
    const end = Math.min(lines.length - 1, hit + FIND_CONTEXT_LINES);
    const block: string[] = [];
    if (lastPrinted >= 0 && start > lastPrinted + 1) block.push('--');
    for (let i = start; i <= end; i++) {
      const isHit = hits.includes(i);
      block.push(`L${lines[i]!.n}${isHit ? ' > ' : '   '}${excerpt(renderLine(lines[i]!, fresh, false), firstWord)}`);
    }
    const size = block.join('\n').length + 1;
    if (shown > 0 && used + size > FIND_MAX_CHARS) break;
    out.push(...block);
    used += size;
    // Hits inside this block were printed with it.
    shown += hits.filter((h) => h >= start && h <= end && h > lastPrinted).length;
    lastPrinted = Math.max(lastPrinted, end);
  }
  shown = Math.min(shown, hits.length);
  const rest = hits.length - shown;
  let notice = rest > 0
    ? `… ${rest} more match${rest === 1 ? '' : 'es'} not shown: narrow your query (a longer phrase), or browser_snapshot {around:"L${lines[hits[shown]!]!.n}"} for the next one.`
    : 'For more around a match: browser_snapshot {around:"<ref or L-number>"}.';
  if (hidden.matches > 0) {
    out.push(hidden.body);
    notice += `\n${hidden.matches} more match${hidden.matches === 1 ? ' is' : 'es are'} in collapsed or hidden parts of the page (marked "collapsed"): open the section and snapshot again to act on them.`;
  }
  return { matches: hits.length, shown, hidden: hidden.matches, body: out.join('\n'), notice };
}

const FIND_MAX_COLLAPSED = 4;

/** Matches in the page's collapsed or hidden text, each with the heading it sits under. */
function findCollapsed(snap: ViewSnapshot, needle: string, words: string[]): { matches: number; body: string } {
  if (!needle || !Array.isArray(snap.collapsed)) return { matches: 0, body: '' };
  const out: string[] = [];
  let matches = 0;
  for (const part of snap.collapsed) {
    if (!part || typeof part.t !== 'string') continue;
    const low = part.t.toLowerCase();
    let at = low.indexOf(needle);
    let first = needle;
    if (at < 0 && words.length > 1 && words.every((w) => low.includes(w))) { first = words[0]!; at = low.indexOf(first); }
    if (at < 0) continue;
    // Count every occurrence in this part, show the first.
    for (let i = at; i >= 0; i = low.indexOf(first, i + first.length)) matches++;
    if (out.length < FIND_MAX_COLLAPSED) {
      const under = typeof part.h === 'string' && part.h ? ` under ${JSON.stringify(part.h)}` : '';
      out.push(`collapsed${under} > ${excerpt(part.t, first, 200)}`);
    }
  }
  return { matches, body: out.join('\n') };
}

export type ActVerdict = 'no change' | 'page changed' | 'navigated' | 'unknown';

export interface ActView {
  verdict: ActVerdict;
  /** `Result: …` and, for an unchanged page, the state: ours, not page content. */
  head: string;
  /** Page content (delta or page): untrusted, to be wrapped by the caller. Empty for no change. */
  body: string;
  notice: string;
  added: number;
  removed: number;
  changed: number;
  /** True when the result carries the page instead of a delta. */
  fullPage: boolean;
}

interface LineDelta {
  added: ViewLine[];
  changed: ViewLine[];
  removed: ViewLine[];
  nowCovered: number;
}

function countKeys(lines: ViewLine[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const l of lines) counts.set(l.key, (counts.get(l.key) ?? 0) + 1);
  return counts;
}

/** What differs between two snapshots of one document, line by line. */
export function diffLines(before: ViewSnapshot, after: ViewSnapshot): LineDelta {
  const a = buildLines(before);
  const b = buildLines(after);
  const beforeEls = new Map(before.elements.map((el) => [el.ref, elementLine(el, before.url)]));
  const afterEls = new Map(after.elements.map((el) => [el.ref, elementLine(el, after.url)]));
  const changedRefs = new Set<string>();
  const freshRefs = new Set<string>();
  for (const [ref, text] of afterEls) {
    const was = beforeEls.get(ref);
    if (was === undefined) freshRefs.add(ref);
    else if (was !== text) changedRefs.add(ref);
  }

  const budgetB = countKeys(a);
  const added: ViewLine[] = [];
  const changed: ViewLine[] = [];
  const taken = new Set<ViewLine>();
  for (const line of b) {
    if (line.refs.some((r) => changedRefs.has(r))) { changed.push(line); taken.add(line); }
  }
  for (const line of b) {
    const left = budgetB.get(line.key) ?? 0;
    if (left > 0) budgetB.set(line.key, left - 1);
    if (taken.has(line)) continue;
    // New text, or known text that can be tapped only now (a ref the page did not have before).
    if (left === 0 || line.refs.some((r) => freshRefs.has(r))) added.push(line);
  }
  const budgetA = countKeys(b);
  const changedOld = new Set<string>(changedRefs);
  const removed: ViewLine[] = [];
  for (const line of a) {
    const left = budgetA.get(line.key) ?? 0;
    if (left > 0) { budgetA.set(line.key, left - 1); continue; }
    // The old form of a changed element is not a removal.
    if (line.refs.length > 0 && line.refs.every((r) => changedOld.has(r))) continue;
    removed.push(line);
  }
  // Elements that are still there but lost their ref (a dialog or overlay came up over them).
  const blockedKeys = countKeys(b.filter((l) => l.kind === 'blocked'));
  const wasBlocked = countKeys(a.filter((l) => l.kind === 'blocked'));
  let nowCovered = 0;
  for (const [key, count] of blockedKeys) nowCovered += Math.max(0, count - (wasBlocked.get(key) ?? 0));
  const addedBlocked = added.filter((l) => l.kind === 'blocked').length;
  return { added, changed, removed, nowCovered: Math.max(0, nowCovered - addedBlocked) };
}

/**
 * What an action did to the page, in as little text as tells it: a verdict, the state, then a
 * bounded delta. A navigation, a new tab, or a change of most of the page returns the page itself.
 */
export function renderActResult(
  before: ViewSnapshot | null | undefined,
  after: ViewSnapshot,
  options: { newTab?: string; pageChars?: number } = {},
): ActView {
  const pageChars = options.pageChars ?? ACT_PAGE_CHARS;
  const fullPage = (verdict: ActVerdict, head: string, counts = { added: 0, removed: 0, changed: 0 }): ActView => {
    const page = renderSnapshot(after, { maxChars: pageChars, previous: before });
    return { verdict, head, body: page.body, notice: page.notice, ...counts, fullPage: true };
  };
  if (options.newTab) return fullPage('navigated', `Result: navigated to ${after.url} (new tab ${options.newTab})`);
  if (!before) return fullPage('unknown', 'Result: done; no snapshot from before this action to compare with. The page now:');
  if (!sameDocument(before.url, after.url)) return fullPage('navigated', `Result: navigated to ${after.url}`);

  const delta = diffLines(before, after);
  const counts = { added: delta.added.length, removed: delta.removed.length, changed: delta.changed.length };
  const total = counts.added + counts.removed + counts.changed;
  const dialogsBefore = (before.page?.dialogs ?? []).join('|');
  const dialogsAfter = (after.page?.dialogs ?? []).join('|');
  if (total === 0 && delta.nowCovered === 0 && dialogsBefore === dialogsAfter) {
    const state = stateLine(after, false);
    return { verdict: 'no change', head: `Result: no change${state ? `\n${state}` : ''}`, body: '', notice: '', ...counts, fullPage: false };
  }
  const summary = `(+${counts.added} −${counts.removed} ~${counts.changed})`;
  const afterLines = Math.max(1, buildLines(after).length);
  if (total / afterLines >= DELTA_FULL_SNAPSHOT_RATIO) {
    return fullPage('page changed', `Result: page changed ${summary}; most of the page is different, so here it is (* = new):`, counts);
  }

  const fresh = newRefs(before, after);
  const out: string[] = [];
  const state = stateLine(after);
  if (state) out.push(state);
  let used = out.join('\n').length;
  let hidden = 0;
  const put = (sign: string, line: ViewLine): void => {
    const text = `${sign} ${cut(renderLine(line, fresh, false), 300)}`;
    if (out.length >= DELTA_MAX_LINES || used + text.length + 1 > DELTA_MAX_CHARS) { hidden++; return; }
    out.push(text);
    used += text.length + 1;
  };
  // In page order: what is new or different first, what went away after it.
  const shownNew = [...delta.added.map((l) => ({ l, sign: '+' })), ...delta.changed.map((l) => ({ l, sign: '~' }))]
    .sort((x, y) => x.l.n - y.l.n);
  for (const item of shownNew) put(item.sign, item.l);
  const removedShown = delta.removed.slice(0, 8);
  for (const line of removedShown) put('-', line);
  hidden += delta.removed.length - removedShown.length;
  if (delta.nowCovered > 0) {
    out.push(`${delta.nowCovered} element${delta.nowCovered === 1 ? ' is' : 's are'} now covered or disabled and ${delta.nowCovered === 1 ? 'has' : 'have'} no ref until that ends.`);
  }
  const notice = hidden > 0 ? `… ${hidden} more changed lines not shown; browser_snapshot shows the page.` : '';
  return {
    verdict: 'page changed',
    head: `Result: page changed ${summary} — + added, ~ changed, - removed, * new ref`,
    body: out.join('\n'), notice, ...counts, fullPage: false,
  };
}
