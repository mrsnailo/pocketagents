import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it, afterEach } from 'node:test';
import {
  ACT_PAGE_CHARS, DELTA_MAX_LINES, FIND_MAX_CHARS, FIND_MAX_MATCHES, SNAPSHOT_MAX_CHARS,
  buildLines, clampChars, findInSnapshot, newRefs, renderActResult, renderSnapshot, resolveAnchor, stateLine,
  type ViewSnapshot,
} from '../../src/browser/snapshot-view.ts';
import { createBrowserTools } from '../../src/browser/tools.ts';
import { browserToolDescriptions, browserToolSchemas } from '../../src/browser/schemas.ts';
import { InMemoryBrowserTaskStore, type BrowserTask } from '../../src/browser/tasks.ts';
import type { BrowserAction, BrowserResult } from '../../src/browser/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

/**
 * Fixtures are real output of the device page script (pa-snapshot.js) run in headless Chrome over
 * the pages next to them; `after` is the same page after its `__mutate()` ran. Regenerate with
 * test/fixtures/browser/generate.mjs.
 */
function fixture(name: string): { before: ViewSnapshot; after: ViewSnapshot } {
  return JSON.parse(readFileSync(new URL(`../fixtures/browser/${name}.json`, import.meta.url), 'utf8'));
}
const shop = fixture('shop');
const long = fixture('long');
const consent = fixture('consent');

describe('snapshot rendering', () => {
  it('renders the page in document order with a header, state, landmarks, text and refs', () => {
    const view = renderSnapshot(shop.before);
    assert.strictEqual(view.ok, true);
    const lines = view.body.split('\n');
    assert.strictEqual(lines[0], 'Page: Field Notes Supply — Notebooks — https://fixtures.example/shop');
    assert.match(lines[1], /^State: scroll 0 pages above, 0\.\d below$/);
    assert.ok(view.body.includes('  navigation "Primary":\n    [e2] link "Notebooks" -> /notebooks'));
    assert.ok(view.body.includes('    ### [e10] link "Pocket Dot Grid" -> /p/pocket-dot'));
    // Links inside a paragraph stay in the sentence instead of breaking it up.
    assert.match(view.body, /Read about \[e8: the paper we use\] and our \[e9: 30-day returns policy\] before you order/);
    assert.ok(view.body.includes('    Rest of world | $15.00 | [e15: Get a quote]'));
    assert.ok(view.body.includes('[e18] combobox "Topic" value="New products" options=["New products","Sales","Workshops"]'));
    assert.strictEqual(view.notice, '');
    assert.strictEqual(view.shownLines, view.totalLines);
  });

  it('gives no ref to an element a tap cannot reach, and says why', () => {
    const view = renderSnapshot(shop.before);
    assert.ok(view.body.includes('    button "Sold out" (disabled)'));
    assert.ok(!shop.before.elements.some((el) => el.name === 'Sold out'));

    const covered = renderSnapshot(consent.before);
    assert.match(covered.body, /State: .*open: dialog "Cookie choices"/);
    assert.ok(covered.body.includes('  link "Harbour bridge reopens after repairs" -> /story/harbour-bridge (covered)'));
    assert.ok(covered.body.includes('  button "Load more stories" (covered)'));
    assert.ok(covered.body.includes('(ignores taps)'));
    assert.deepStrictEqual(consent.before.elements.map((el) => el.name), ['Accept all', 'Reject all']);
    // Every ref in the text is a real element, and the other way round.
    const refs = new Set([...covered.body.matchAll(/\[(e\d+)[\]:]/g)].map((m) => m[1]));
    assert.deepStrictEqual([...refs].sort(), ['e1', 'e2']);
  });

  it('mode interactive keeps elements and structure; mode text keeps the words without refs', () => {
    const interactive = renderSnapshot(shop.before, { mode: 'interactive' });
    assert.ok(interactive.body.includes('  [e8] link "the paper we use" -> /about/paper'));
    assert.ok(!interactive.body.includes('Every notebook is stitched'));
    assert.ok(interactive.body.includes('  ## Popular this week'), 'headings stay as landmarks');

    const text = renderSnapshot(shop.before, { mode: 'text' });
    assert.ok(text.body.includes('Read about the paper we use and our 30-day returns policy'));
    assert.ok(!/\[e\d+/.test(text.body));
    assert.ok(text.body.length < renderSnapshot(shop.before).body.length);
  });

  it('cuts a long page at the cap and says how to get the rest', () => {
    const view = renderSnapshot(long.before, { maxChars: 2000 });
    assert.ok(view.body.length <= 2000, `body is ${view.body.length}`);
    assert.strictEqual(view.totalLines, 490);
    const m = /^… (\d+) more lines not shown \(the page has 490\)\. Continue: browser_snapshot \{from:"L(\d+)"\}\. Search: browser_find \{query\}\.$/.exec(view.notice);
    assert.ok(m, view.notice);
    assert.strictEqual(Number(m[1]) + view.shownLines, 490);

    // Following the notice continues exactly where the first part stopped, without a gap.
    const next = renderSnapshot(long.before, { from: `L${m[2]}`, maxChars: 2000 });
    const lastShown = view.body.split('\n').at(-1)!;
    const all = buildLines(long.before).map((l) => l.text.trim());
    const firstNext = next.body.split('\n')[3].trim();
    assert.strictEqual(all.indexOf(firstNext), all.indexOf(lastShown.trim()) + 1);
    assert.match(next.body, new RegExp(`From line L${m[2]} of 490:`));
  });

  it('the default cap leaves room under the tool result cap, and maxChars is clamped', () => {
    assert.ok(renderSnapshot(long.before).body.length <= 12_000);
    assert.ok(renderSnapshot(long.before, { maxChars: clampChars(99_999) }).body.length <= SNAPSHOT_MAX_CHARS);
    assert.strictEqual(clampChars(99_999), SNAPSHOT_MAX_CHARS);
    assert.strictEqual(clampChars(10), 1000);
    assert.strictEqual(clampChars(undefined), 12_000);
    assert.ok(SNAPSHOT_MAX_CHARS < 16_000, 'the continuation notice must survive the 16k tool result cap');
  });

  it('from starts at a ref, a line or a text and runs to the end', () => {
    const byRef = renderSnapshot(shop.before, { from: 'e16' });
    assert.match(byRef.body, /From line L34 of 42:\n {4}\[e16\] textbox "Email address"/);
    assert.ok(!byRef.body.includes('[e2] link'));
    assert.ok(byRef.body.includes('[e22] link "Follow us"'), 'runs to the end of the page');

    const byText = renderSnapshot(shop.before, { from: 'shipping rates' });
    assert.ok(byText.body.includes('  ## Shipping rates\n  table "Rates by region":'));
    assert.ok(!byText.body.includes('Popular this week'));

    const byLine = renderSnapshot(long.before, { from: 'L400', maxChars: 1000 });
    assert.match(byLine.body, /From line L400 of 490:/);
    assert.match(byLine.notice, /Continue: browser_snapshot \{from:"L4\d\d"\}/);
  });

  it('around shows only the neighbourhood of an anchor', () => {
    const view = renderSnapshot(long.before, { around: 'e120' });
    assert.ok(view.body.includes('[e120] link'));
    assert.match(view.body, /Lines L\d+–L\d+ of 490:/);
    assert.ok(view.shownLines <= 30, `${view.shownLines} lines`);
    assert.ok(view.body.length < 2500);
    assert.ok(!view.body.includes('[e4] link'));
  });

  it('depth folds deeper levels into a count that says how to open them', () => {
    const view = renderSnapshot(long.before, { depth: 0 });
    assert.ok(view.body.includes('navigation "Years":\n  … 3 lines, 3 refs (from:"L2")'));
    assert.match(view.body, /main:\n {2}… 485 lines, 241 refs \(from:"L6"\)/);
    assert.ok(view.body.length < 400);
    // The folded part opens with the anchor the marker names.
    const opened = renderSnapshot(long.before, { from: 'L2', maxChars: 1000 });
    assert.ok(opened.body.includes('  [e1] link "2026"'));
  });

  it('an anchor that is not on the page is an error that says what to do', () => {
    for (const opts of [{ from: 'e999' }, { around: 'no such words here' }, { from: 'L9999' }]) {
      const view = renderSnapshot(shop.before, opts);
      assert.strictEqual(view.ok, false);
      assert.match(view.error ?? '', /browser_find|browser_snapshot/);
    }
    assert.strictEqual(resolveAnchor(buildLines(shop.before), 'e14')?.valueOf() !== undefined, true);
  });

  it('marks refs that are new since the previous snapshot of the same page', () => {
    assert.deepStrictEqual([...newRefs(shop.before, shop.after)].sort(), ['e24', 'e25']);
    const view = renderSnapshot(shop.after, { previous: shop.before });
    assert.ok(view.body.includes('*[e24] button "Keep shopping"'));
    assert.ok(!/\*\[e1\]/.test(view.body));
    // Another document: everything would be new, so nothing is marked.
    assert.strictEqual(newRefs({ ...shop.before, url: 'https://fixtures.example/other' }, shop.after).size, 0);
    assert.ok(!renderSnapshot(shop.after).body.includes('*['));
  });

  it('a snapshot without a tree (plain device text) still renders, capped', () => {
    const legacy: ViewSnapshot = { url: 'https://example.com/', title: 'Example', elements: [{ ref: 'e1', role: 'link', name: 'More' }], text: 'Page: Example\n[e1] link "More"' };
    const view = renderSnapshot(legacy);
    assert.strictEqual(view.ok, true);
    assert.ok(view.body.includes('[e1] link "More"'));
  });

  it('the state line reports tab, scroll position and open dialogs', () => {
    assert.match(stateLine(long.after), /^State: scroll 2\.\d pages above, 22\.\d below$/);
    assert.strictEqual(stateLine({ ...consent.after, tabId: 't2', tabCount: 3 }), 'State: tab t2 of 3 · page fits the screen');
    assert.match(stateLine(shop.after), /open: dialog "Added to cart"$/);
    assert.match(stateLine(shop.after, false), /1 dialog open$/);
  });
});

describe('browser_find', () => {
  it('finds text in collapsed sections and says it is collapsed', () => {
    const page = { ...long.before, collapsed: [
      { h: 'Contents', t: 'Overview History Geography' },
      { h: 'Etymology', t: 'The Licchavi period inscriptions name the city. Later Licchavi rulers built temples.' },
    ] };
    const only = findInSnapshot(page, 'Licchavi');
    assert.strictEqual(only.matches, 0);
    assert.strictEqual(only.hidden, 2);
    assert.match(only.body, /^collapsed under "Etymology" > The Licchavi period/);
    assert.match(only.notice, /collapsed or hidden parts of the page do/);
    const both = findInSnapshot({ ...page, collapsed: [{ t: 'a WEBHOOK note' }] }, 'WEBHOOK');
    assert.strictEqual(both.matches, 1);
    assert.strictEqual(both.hidden, 1);
    assert.match(both.body, /\ncollapsed > a WEBHOOK note$/);
    assert.match(findInSnapshot(page, 'zzzz-none').notice, /collapsed sections included/);
  });

  it('returns the matching line with context, refs and page line numbers', () => {
    const found = findInSnapshot(long.before, 'WEBHOOK');
    assert.strictEqual(found.matches, 1);
    assert.strictEqual(found.shown, 1);
    const lines = found.body.split('\n');
    assert.strictEqual(lines.length, 5, 'two lines of context on each side');
    assert.match(lines[2], /^L217 > .*\[e108: webhook retry policy\]/);
    assert.match(lines[0], /^L215 {3}### \[e107\] link "Release 137"/);
    // The line number is a working anchor.
    assert.ok(renderSnapshot(long.before, { around: 'L217' }).body.includes('webhook retry policy'));
  });

  it('caps many matches and tells the model to narrow the query', () => {
    const found = findInSnapshot(long.before, 'offline cache');
    assert.strictEqual(found.matches, 40);
    assert.ok(found.shown <= FIND_MAX_MATCHES);
    assert.ok(found.body.length <= FIND_MAX_CHARS, `body is ${found.body.length}`);
    assert.match(found.notice, /^… \d+ more matches not shown: narrow your query/);
    assert.strictEqual(Number(/… (\d+) more/.exec(found.notice)![1]) + found.shown, 40);
    assert.ok(found.body.includes('\n--\n'), 'blocks that are apart are separated');
  });

  it('finds elements by name and blocked elements too', () => {
    const found = findInSnapshot(shop.before, 'sold out');
    assert.strictEqual(found.matches, 1);
    assert.match(found.body, /> button "Sold out" \(disabled\)/);
    assert.match(findInSnapshot(shop.before, 'get a quote').body, /> .*\[e15: Get a quote\]/);
  });

  it('no match says so and suggests what to try', () => {
    const found = findInSnapshot(long.before, 'zebra');
    assert.strictEqual(found.matches, 0);
    assert.strictEqual(found.body, '');
    assert.match(found.notice, /No line on the page contains "zebra"/);
  });
});

describe('action results', () => {
  it('an unchanged page is one verdict line and the state', () => {
    const view = renderActResult(shop.before, shop.before);
    assert.strictEqual(view.verdict, 'no change');
    assert.strictEqual(view.head.split('\n')[0], 'Result: no change');
    assert.strictEqual(view.body, '');
    assert.ok(view.head.length < 120);
  });

  it('a changed page returns only the lines that changed, with new refs marked', () => {
    const view = renderActResult(shop.before, shop.after);
    assert.strictEqual(view.verdict, 'page changed');
    assert.strictEqual(view.fullPage, false);
    assert.match(view.head, /^Result: page changed \(\+6 −1 ~0\)/);
    assert.match(view.body, /^State: .*open: dialog "Added to cart"\n/);
    assert.ok(view.body.includes('+ dialog "Added to cart":'));
    assert.ok(view.body.includes('+ *[e24] button "Keep shopping"'));
    assert.ok(view.body.includes('- [e5] link "Cart (0)" -> /cart'));
    // What the dialog covers lost its refs: one line says so instead of 19 changed lines.
    assert.match(view.body, /19 elements are now covered or disabled and have no ref until that ends\./);
    assert.ok(!view.body.includes('Subscribe'));
    assert.ok(view.body.length < renderSnapshot(shop.after).body.length / 3);
  });

  it('a small change on a long page stays small', () => {
    const view = renderActResult(long.before, long.after);
    assert.strictEqual(view.fullPage, false);
    assert.strictEqual(view.added, 2);
    assert.strictEqual(view.body.split('\n').slice(1).join('\n'), '+ ### *[e245] link "Release 241" -> /releases/241\n+ Adds dark mode; build 2687.');
    assert.match(view.body, /^State: scroll 2\.\d pages above/);
  });

  it('falls back to the compact page when most of it changed', () => {
    const view = renderActResult(consent.before, consent.after);
    assert.strictEqual(view.verdict, 'page changed');
    assert.strictEqual(view.fullPage, true);
    assert.match(view.head, /most of the page is different/);
    assert.ok(view.body.startsWith('Page: Morning Brief'));
    assert.ok(view.body.includes('*[e3] link "Harbour bridge reopens after repairs"'));
    assert.ok(!view.body.includes('Cookie choices'));
    assert.ok(view.body.length <= ACT_PAGE_CHARS);
  });

  it('bounds a delta with many changed lines', () => {
    // Every other release line is renamed: far under 70% of the tree, far over the line cap.
    const after: ViewSnapshot = JSON.parse(JSON.stringify(long.before));
    let n = 0;
    after.elements = after.elements.map((el) => (el.role === 'link' && /^Release/.test(el.name) && n++ % 2 === 0 ? { ...el, name: `${el.name} (yanked)` } : el));
    const view = renderActResult(long.before, after);
    assert.strictEqual(view.fullPage, false);
    assert.ok(view.changed + view.added + view.removed > DELTA_MAX_LINES);
    assert.ok(view.body.split('\n').length <= DELTA_MAX_LINES + 2, `${view.body.split('\n').length} lines`);
    assert.match(view.notice || view.body, /more changed lines not shown/);
  });

  it('another address is a navigation: verdict with the url, then the new page, capped', () => {
    const view = renderActResult(shop.before, long.before);
    assert.strictEqual(view.verdict, 'navigated');
    assert.strictEqual(view.head.split('\n')[0], 'Result: navigated to https://fixtures.example/long');
    assert.ok(view.body.startsWith('Page: Changelog archive'));
    assert.ok(view.body.length <= ACT_PAGE_CHARS);
    assert.match(view.notice, /Continue: browser_snapshot \{from:"L\d+"\}/);
    assert.ok(!view.body.includes('*['), 'a new page has no "new" marks');
  });

  it('a new tab is reported in the verdict', () => {
    const view = renderActResult(shop.before, { ...long.before, tabId: 't2', tabCount: 2 }, { newTab: 't2' });
    assert.strictEqual(view.verdict, 'navigated');
    assert.match(view.head, /^Result: navigated to https:\/\/fixtures\.example\/long \(new tab t2\)/);
    assert.match(view.body, /State: tab t2 of 2/);
  });

  it('without a snapshot from before there is nothing to compare: the page is returned', () => {
    const view = renderActResult(null, shop.before);
    assert.match(view.head, /^Result: done; no snapshot from before this action/);
    assert.ok(view.body.startsWith('Page: Field Notes Supply'));
  });
});

describe('browser tools over the snapshot view', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { for (const c of cleanups.splice(0)) c(); });

  function activeTask(overrides: Partial<BrowserTask> = {}): BrowserTask {
    return {
      taskId: 'task-1', agentId: 'agent-a', sessionId: 'sess-a', goal: 'read the changelog',
      domains: ['fixtures.example'], space: 'owner', spaceKey: null, status: 'active', approvalId: 'ap-1',
      createdAt: Date.now(), expiresAt: Date.now() + 60_000, lastSnapshot: null, mode: 'AGENT',
      httpHosts: [], flowHintShown: true, ...overrides,
    } as BrowserTask;
  }

  function harness(reply: (a: BrowserAction) => Partial<BrowserResult>, task: Partial<BrowserTask> = {}) {
    const g = createTempDb('global');
    const p = createTempDb('project');
    cleanups.push(g.cleanup, p.cleanup);
    const store = new InMemoryBrowserTaskStore();
    store.set(activeTask(task));
    const dispatched: BrowserAction[] = [];
    const approval = async () => ({ status: 'approved' }) as never;
    const tools = createBrowserTools(
      { dispatchAction: async (a: BrowserAction) => { dispatched.push(a); return { actionId: a.actionId, ok: true, status: 'ok', ...reply(a) } as BrowserResult; }, requestApproval: approval },
      store, approval, () => {}, () => {}, new NotesManager(p.db, 'p1'), new DbConfigManager(g.db),
    );
    return { tools: tools as unknown as Record<string, (args: Record<string, unknown>) => Promise<{ ok: boolean; text: string; error?: string; data?: Record<string, unknown> }>>, store, dispatched };
  }
  const device = (snap: ViewSnapshot) => ({ resultText: '', resultJson: snap as never });

  it('schemas: browser_find exists, snapshots take from / around / depth, and the cap fits the result cap', () => {
    const snap = browserToolSchemas.browser_snapshot as { properties: Record<string, { maximum?: number }>; additionalProperties: boolean };
    assert.deepStrictEqual(Object.keys(snap.properties).sort(), ['around', 'depth', 'from', 'maxChars', 'mode', 'taskId']);
    assert.strictEqual(snap.properties.maxChars.maximum, SNAPSHOT_MAX_CHARS);
    const find = browserToolSchemas.browser_find as { required: string[]; additionalProperties: boolean };
    assert.deepStrictEqual(find.required, ['taskId', 'query']);
    assert.strictEqual(find.additionalProperties, false);
    assert.deepStrictEqual(Object.keys(browserToolDescriptions).sort(), Object.keys(browserToolSchemas).sort());
    for (const [name, text] of Object.entries(browserToolDescriptions)) assert.ok(text.length <= 700, `${name} description is ${text.length} chars`);
  });

  it('browser_snapshot asks the device for the tree and returns the page as untrusted text with our notice outside', async () => {
    const h = harness(() => device(long.before));
    const res = await h.tools.browser_snapshot({ taskId: 'task-1' });
    assert.strictEqual(res.ok, true, res.text);
    assert.deepStrictEqual(h.dispatched[0].options, { mode: 'tree' });
    assert.match(res.text, /source="browser:fixtures\.example" snapshot="s1"/);
    assert.ok(res.text.length < 16_000, `result is ${res.text.length} chars`);
    assert.match(res.text.trimEnd().split('\n').at(-1)!, /^… \d+ more lines not shown/);
    assert.strictEqual((res.data!.elements as unknown[]).length, 244, 'elements stay available structurally');
    assert.strictEqual(res.data!.tree, undefined, 'the tree is not sent twice');
    assert.strictEqual(h.store.get('task-1')!.lastSnapshot!.id, 's1');
  });

  it('browser_snapshot scopes with from / around / depth and rejects an anchor that is not there', async () => {
    const h = harness(() => device(long.before));
    const around = await h.tools.browser_snapshot({ taskId: 'task-1', around: 'e120' });
    assert.ok(around.text.includes('[e120] link'));
    assert.ok(around.text.length < 3000);
    const folded = await h.tools.browser_snapshot({ taskId: 'task-1', depth: 0 });
    assert.match(folded.text, /… 485 lines, 241 refs \(from:"L6"\)/);
    const from = await h.tools.browser_snapshot({ taskId: 'task-1', from: 'L480' });
    assert.match(from.text, /From line L480 of 490:/);
    const missing = await h.tools.browser_snapshot({ taskId: 'task-1', from: 'e999' });
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(missing.error, 'NOT_ON_PAGE');
  });

  it('browser_find takes a fresh snapshot and returns only the matches', async () => {
    const h = harness(() => device(long.before));
    const res = await h.tools.browser_find({ taskId: 'task-1', query: 'webhook' });
    assert.strictEqual(res.ok, true, res.text);
    assert.strictEqual(h.dispatched.filter((a) => a.action === 'snapshot').length, 1);
    assert.match(res.text, /^1 line matches "webhook"/);
    assert.match(res.text, /L217 > .*\[e108: webhook retry policy\]/);
    assert.ok(res.text.length < 900, `result is ${res.text.length} chars`);
    assert.deepStrictEqual({ matches: res.data!.matches, shown: res.data!.shown }, { matches: 1, shown: 1 });
    // The refs it returned can be acted on: the snapshot is the task's latest.
    assert.ok(h.store.get('task-1')!.lastSnapshot!.elements.some((el) => el.ref === 'e108'));

    const many = await h.tools.browser_find({ taskId: 'task-1', query: 'offline cache' });
    assert.match(many.text, /^40 lines match "offline cache", first \d+ shown/);
    assert.match(many.text, /narrow your query/);
    assert.ok(many.text.length < 4000);

    const none = await h.tools.browser_find({ taskId: 'task-1', query: 'zebra' });
    assert.strictEqual(none.ok, true);
    assert.match(none.text, /No line on the page contains "zebra"/);

    const empty = await h.tools.browser_find({ taskId: 'task-1', query: '  ' });
    assert.strictEqual(empty.error, 'INVALID_ARGUMENTS');
  });

  it('browser_find refuses a closed task and one the owner has taken over', async () => {
    const closed = harness(() => device(long.before), { status: 'closed' });
    assert.strictEqual((await closed.tools.browser_find({ taskId: 'task-1', query: 'x' })).error, 'TASK_CLOSED');
    assert.strictEqual((await closed.tools.browser_find({ taskId: 'nope', query: 'x' })).error, 'TASK_NOT_FOUND');
    assert.strictEqual(closed.dispatched.length, 0);
  });

  it('browser_act returns the verdict and the delta instead of the whole element list', async () => {
    const h = harness((a) => (a.action === 'act'
      ? { resultJson: { act: { ref: 'e11', name: 'Add to cart' }, after: shop.after } as never }
      : device(shop.before)));
    await h.tools.browser_snapshot({ taskId: 'task-1' });
    const res = await h.tools.browser_act({ taskId: 'task-1', ref: 'e11', kind: 'click' });
    assert.strictEqual(res.ok, true, res.text);
    const lines = res.text.split('\n');
    assert.strictEqual(lines[0], 'Clicked [e11] "Add to cart".');
    assert.match(lines[1], /^Result: page changed \(\+6 −1 ~0\)/);
    assert.match(res.text, /\+ \*\[e24\] button "Keep shopping"/);
    assert.ok(!res.text.includes('Subscribe'), 'unchanged elements are not repeated');
    assert.ok(res.text.length < 900, `result is ${res.text.length} chars`);
    assert.strictEqual((res.data!.changeSummary as { verdict: string }).verdict, 'page changed');
    assert.strictEqual(h.store.get('task-1')!.lastSnapshot!.id, 's2');
  });

  it('browser_act on an unchanged page is two short lines', async () => {
    const h = harness((a) => (a.action === 'act' ? { resultJson: { act: { ref: 'e17' }, after: shop.before } as never } : device(shop.before)));
    await h.tools.browser_snapshot({ taskId: 'task-1' });
    const res = await h.tools.browser_act({ taskId: 'task-1', ref: 'e17', kind: 'check' });
    assert.match(res.text, /^Toggled \[e17\] "Weekly digest"\.\nResult: no change\nState: /);
    assert.ok(res.text.length < 160);
  });

  it('a click that opens a new tab says so in the verdict and in a note', async () => {
    const h = harness((a) => (a.action === 'act'
      ? { resultJson: { act: { ref: 'e22' }, after: { ...long.before, tabId: 't2', tabCount: 2 }, newTab: 't2' } as never }
      : device(shop.before)));
    await h.tools.browser_snapshot({ taskId: 'task-1' });
    const res = await h.tools.browser_act({ taskId: 'task-1', ref: 'e22', kind: 'click' });
    assert.match(res.text, /new tab t2; it is now the active tab/);
    assert.match(res.text, /Result: navigated to https:\/\/fixtures\.example\/long \(new tab t2\)/);
    assert.ok(res.text.length < ACT_PAGE_CHARS + 1200);
  });

  it('a stale ref says to use the current page or take a new snapshot, and attaches a bounded page', async () => {
    const h = harness((a) => (a.action === 'act'
      ? { ok: false, status: 'error', error: 'STALE_REF', resultJson: { ok: false, error: 'STALE_REF', detail: 'e77 is not on the page any more' } as never }
      : device(long.before)));
    const res = await h.tools.browser_act({ taskId: 'task-1', ref: 'e77', kind: 'click' });
    assert.strictEqual(res.error, 'STALE_REF');
    assert.match(res.text, /Refs are only good for the page they came from: use a ref from the page below, or take a new browser_snapshot\./);
    assert.match(res.text, /The page now \(act on these refs/);
    assert.ok(res.text.length < 5200, `result is ${res.text.length} chars`);
  });

  it('a covered link names what covers it and offers its address', async () => {
    const h = harness((a) => (a.action === 'act'
      ? { ok: false, status: 'error', error: 'NOT_INTERACTABLE', resultJson: { ok: false, error: 'NOT_INTERACTABLE', ref: 'e3', name: 'Harbour bridge reopens after repairs', detail: 'it is covered by dialog "Cookie choices" at its click point, so a tap would land there', blocker: 'dialog "Cookie choices"', href: 'https://fixtures.example/story/harbour-bridge' } as never }
      : device(consent.before)));
    const res = await h.tools.browser_act({ taskId: 'task-1', ref: 'e3', kind: 'click' });
    assert.strictEqual(res.error, 'NOT_INTERACTABLE');
    assert.match(res.text, /covered by dialog "Cookie choices"/);
    assert.match(res.text, /It is a link to https:\/\/fixtures\.example\/story\/harbour-bridge: browser_navigate there instead of tapping it\./);
    assert.match(res.text, /\[e1\] button "Accept all"/);
  });
});
