/**
 * Model-facing descriptions and JSON schemas of the bundled `browser` tools.
 * Kept out of the entry point so they are unit-testable; the copy is the only
 * place the model learns about tabs, Spaces (sessions/incognito) and
 * click-by-text, so keep it concrete.
 */

/** Tabs one browser task may hold at once (the device enforces the same cap). */
export const MAX_TABS_PER_TASK = 4;

/** Tab ids are assigned by the device per task: t1 (the first page), t2, … */
export const TAB_ID_PATTERN = '^t[0-9]{1,4}$';

export const browserToolDescriptions: Record<string, string> = {
  browser_open:
    'Ask the owner to let you use the phone\'s browser for a goal on specific sites. In chat it waits for the owner\'s decision, then returns the taskId and the first page snapshot. ' +
    'space picks the session: "owner" (default) = the owner\'s signed-in browser session (cookies, logins); ' +
    '"agent" = your own persistent session, kept between your tasks and separate from the owner; ' +
    '"ephemeral" = incognito: a fresh, empty session that is deleted with everything in it when the task closes. ' +
    'Use "ephemeral" for anything that should leave no trace or must not be signed in. ' +
    '"agent" and "ephemeral" need Android System WebView 124+ (else SPACE_UNSUPPORTED).',
  browser_snapshot:
    'Read the active tab as an indented outline in page order: text, and elements as [e12] role "name" (act on a ref with browser_act). ' +
    '* marks elements new since your last snapshot; "(covered)" or "(disabled)" elements cannot be tapped and have no ref. ' +
    'Long pages are cut with a notice saying how to continue: read a part with from / around / depth, or search with browser_find instead of reading everything.',
  browser_find:
    'Search the active tab for text (any case) and get only the matching lines with a little context, their refs and page line numbers (L120). ' +
    'Cheaper than a snapshot when you know what you are looking for; open the surroundings with browser_snapshot {around:"L120"}.',
  browser_act:
    'Act on an element of the active tab: by ref from the latest snapshot or find, or click by visible text with `text` when the element has no ref (kind must be "click"). ' +
    'Text matching is exact first, then case-insensitive contains; when several elements match you get their refs to choose from. ' +
    'Returns one verdict line (no change | page changed | navigated to <url>), the tab / scroll / dialog state and only the lines that changed, so no snapshot is needed after it. ' +
    'A click that opens a new tab makes that tab active and says so.',
  browser_navigate: 'Go to a URL in the active tab (inside the task\'s allowed domains), or back.',
  browser_tab:
    `Work with several pages at once in one browser task (max ${MAX_TABS_PER_TASK} tabs, same session and allowed domains). ` +
    'op "new" opens a tab (optional url) and makes it active; "switch" makes tabId active; "close" closes tabId (or the active tab; the last tab cannot be closed, use browser_close); "list" shows all tabs. ' +
    'browser_snapshot, browser_act, browser_navigate, browser_wait and browser_screenshot always apply to the active tab. ' +
    'Links that open a new window (target=_blank) also open as a new tab automatically.',
  browser_wait: 'Wait until the active tab settles, finishes loading, shows text, or shows an element.',
  browser_screenshot: 'Optional: capture the visible page of the active tab as an image file for models that can see images.',
  browser_request_takeover: 'Ask the owner to take over (login, CAPTCHA, 2FA, consent, payment).',
  browser_close: 'Finish the browsing task and release the browser (closes all its tabs; an incognito session is deleted).',
};

export const browserToolSchemas: Record<string, object> = {
  browser_open: {
    type: 'object',
    additionalProperties: false,
    required: ['goal', 'url'],
    properties: {
      goal: { type: 'string', minLength: 3, maxLength: 300 },
      url: { type: 'string', maxLength: 2048 },
      domains: { type: 'array', items: { type: 'string', maxLength: 253 }, maxItems: 10 },
      space: {
        type: 'string',
        enum: ['owner', 'agent', 'ephemeral'],
        default: 'owner',
        description: 'owner = the owner\'s signed-in session (default); agent = your own persistent session; ephemeral = incognito, nothing kept after close.',
      },
      durationMin: { type: 'integer', minimum: 1, maximum: 60, default: 15 },
    },
  },
  browser_snapshot: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId'],
    properties: {
      taskId: { type: 'string' },
      mode: { type: 'string', enum: ['interactive', 'text', 'both'], default: 'both', description: 'interactive = elements only; text = text only.' },
      from: { type: 'string', maxLength: 200, description: 'Start here: a ref ("e12"), a page line ("L120") or text on the page.' },
      around: { type: 'string', maxLength: 200, description: 'Only the lines around a ref, a page line or text.' },
      depth: { type: 'integer', minimum: 0, maximum: 20, description: 'Fold everything nested deeper than this many levels (an overview of a big page).' },
      maxChars: { type: 'integer', minimum: 1000, maximum: 15000, default: 12000 },
    },
  },
  browser_find: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId', 'query'],
    properties: {
      taskId: { type: 'string' },
      query: { type: 'string', minLength: 1, maxLength: 200, description: 'Text to look for: a word or phrase from a label, heading, link or paragraph.' },
    },
  },
  browser_act: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId', 'kind'],
    properties: {
      taskId: { type: 'string' },
      ref: { type: 'string', pattern: '^(f[0-9]+)?e[0-9]{1,5}$', description: 'Element ref from the latest snapshot. Give ref or text (kind "scroll" may give neither to scroll the page).' },
      text: { type: 'string', minLength: 1, maxLength: 200, description: 'Visible text of the element to click when it has no ref (kind "click" only).' },
      kind: { type: 'string', enum: ['click', 'fill', 'select', 'check', 'press', 'scroll'] },
      value: { type: 'string', maxLength: 4000, description: 'fill: the text. select: the option. press: a key such as Enter. scroll: "down", "up", "top", "bottom", pixels ("600", "-300") or screens ("2 pages"); with a ref it scrolls the box around that element.' },
      snapshotId: { type: 'string' },
    },
  },
  browser_navigate: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId'],
    properties: {
      taskId: { type: 'string' },
      url: { type: 'string', maxLength: 2048 },
      back: { type: 'boolean', default: false },
    },
  },
  browser_tab: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId', 'op'],
    properties: {
      taskId: { type: 'string' },
      op: { type: 'string', enum: ['new', 'switch', 'close', 'list'] },
      url: { type: 'string', maxLength: 2048, description: 'op "new": page to open in the new tab (allowed domains only).' },
      tabId: { type: 'string', pattern: TAB_ID_PATTERN, description: 'op "switch"/"close": the tab, e.g. "t2".' },
    },
  },
  browser_wait: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId'],
    properties: {
      taskId: { type: 'string' },
      for: { type: 'string', enum: ['load', 'settle', 'text', 'ref'], default: 'settle' },
      value: { type: 'string', maxLength: 200 },
      timeoutMs: { type: 'integer', minimum: 500, maximum: 30000, default: 10000 },
    },
  },
  browser_screenshot: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId'],
    properties: {
      taskId: { type: 'string' },
      maxWidth: { type: 'integer', minimum: 240, maximum: 1080, default: 720 },
    },
  },
  browser_request_takeover: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId', 'reason'],
    properties: {
      taskId: { type: 'string' },
      reason: { type: 'string', enum: ['login', 'captcha', '2fa', 'consent', 'payment', 'other'] },
      message: { type: 'string', maxLength: 200 },
    },
  },
  browser_close: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId'],
    properties: {
      taskId: { type: 'string' },
    },
  },
};
