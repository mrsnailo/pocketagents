// PocketAgents page snapshot. Evaluated fresh per call as
//   (function (opts) { ... })(OPTS)
// Produces a compact view of the page so models without vision can read it and act on it by ref:
// `elements` (everything that has a ref) and `tree` (the page in document order: landmarks,
// headings, text and elements). The runtime renders, scopes, searches and diffs the tree; this
// script only measures the page. Sensitive field values never leave the page.
// mode "text" keeps the small legacy shape (plain page text, no tree) for liveness and text waits.
(function (opts) {
  'use strict';
  var MAX_CHARS = Math.max(1000, Math.min(opts.maxChars || 12000, 24000));
  var MAX_ELEMENTS = Math.max(10, Math.min(opts.maxElements || 500, 500));
  // The result crosses a Binder transaction (about 1 MB): bound the tree, and say when it was cut.
  var TREE_MAX_NODES = 2000;
  var TREE_MAX_CHARS = 120000;
  var TREE_SCAN_CAP = 30000;
  var TEXT_CHUNK = 600;
  var doc = document;
  var scope = doc;
  if (opts.selector) {
    try { scope = doc.querySelector(opts.selector) || null; } catch (e) { scope = null; }
    if (!scope) return JSON.stringify({ ok: false, error: 'SELECTOR_NOT_FOUND' });
  }

  var INTERACTIVE = 'a[href],button,input,select,textarea,summary,[contenteditable="true"],[onclick],' +
    '[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],' +
    '[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider]';
  var SENSITIVE_NAME = /(passw|cvv|cvc|otp|one.?time|\bpin\b|ssn|card.?num|security.?code|iban|routing)/i;
  var COMMIT_NAME = /\b(buy|pay|order|checkout|purchase|send|post|publish|delete|remove|transfer|confirm|submit|subscribe|book|reserve|sign.?up)\b/i;

  function clean(s, max) {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return max && s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function visible(el) {
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    var cs = window.getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0.05;
  }

  function inViewport(el) {
    var r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
  }

  function role(el) {
    var explicit = el.getAttribute('role');
    if (explicit) return explicit;
    var tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      var t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio') return t;
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
      if (t === 'search') return 'searchbox';
      if (t === 'range') return 'slider';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return 'button';
  }

  function labelText(el) {
    var aria = el.getAttribute('aria-label');
    if (aria) return aria;
    var by = el.getAttribute('aria-labelledby');
    if (by) {
      var parts = by.split(/\s+/).map(function (id) {
        var n = doc.getElementById(id);
        return n ? n.textContent : '';
      });
      if (parts.join('').trim()) return parts.join(' ');
    }
    if (el.id) {
      try {
        var lab = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lab) return lab.textContent;
      } catch (e) { /* ignore */ }
    }
    var wrap = el.closest && el.closest('label');
    if (wrap) return wrap.textContent;
    return el.getAttribute('placeholder') || el.getAttribute('alt') || el.getAttribute('title') ||
      (el.tagName === 'INPUT' ? el.value && /^(submit|button)$/i.test(el.type) ? el.value : el.name : '') ||
      el.innerText || el.textContent || '';
  }

  function isSensitive(el, name) {
    var type = (el.getAttribute('type') || '').toLowerCase();
    var ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (type === 'password') return 'password';
    if (ac.indexOf('cc-') === 0) return 'payment';
    if (ac === 'one-time-code') return 'otp';
    if (ac === 'current-password' || ac === 'new-password') return 'password';
    var hint = [el.getAttribute('name'), el.id, name].join(' ');
    return SENSITIVE_NAME.test(hint) ? 'secret' : null;
  }

  function maskValue(v) {
    if (/^[^@\s]+@[^@\s]+$/.test(v)) return v[0] + '***@' + v.split('@')[1];
    if (/^\+?[\d\s().-]{7,}$/.test(v)) return v.replace(/\d(?=\d{2})/g, '•');
    return clean(v, 120);
  }

  // "Click anything": elements that are clickable without matching INTERACTIVE
  // (JS listeners on divs/spans, cards, icon buttons). Gathered in the same DOM
  // pass, filtered cheaply, and only then styled, with hard caps so a huge page
  // stays fast: tabindex>=0, or cursor:pointer on an element that carries direct
  // text or an icon (the pointer root is climbed so inherited cursors collapse).
  var EXTRA_SCAN_CAP = 6000;
  var EXTRA_STYLE_CAP = 1500;
  var extraScanned = 0;
  var extraStyled = 0;
  var extraCandidates = [];

  function hasDirectContent(el) {
    for (var n = el.firstChild, i = 0; n && i < 12; n = n.nextSibling, i++) {
      if (n.nodeType === 3) {
        if (/\S/.test(n.nodeValue || '')) return true;
      } else if (n.nodeType === 1) {
        var t = n.tagName;
        if (t === 'IMG' || t === 'SVG' || t === 'svg' || t === 'I' || t === 'PICTURE') return true;
      }
    }
    return false;
  }

  function maybeExtra(el) {
    if (extraScanned >= EXTRA_SCAN_CAP) return;
    extraScanned++;
    var tag = el.tagName;
    if (tag === 'HTML' || tag === 'BODY' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'HEAD' ||
        tag === 'OPTION' || tag === 'LABEL') return;
    var ti = el.getAttribute('tabindex');
    if ((ti !== null && parseInt(ti, 10) >= 0) || hasDirectContent(el)) extraCandidates.push(el);
  }

  function pointer(el) {
    if (extraStyled >= EXTRA_STYLE_CAP) return false;
    extraStyled++;
    try { return window.getComputedStyle(el).cursor === 'pointer'; } catch (e) { return false; }
  }

  function collect(root, out) {
    var list = root.querySelectorAll(INTERACTIVE);
    for (var i = 0; i < list.length; i++) out.push(list[i]);
    var all = root.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      if (all[j].shadowRoot) collect(all[j].shadowRoot, out);
      maybeExtra(all[j]);
    }
    return out;
  }

  /** The clickable element an extra candidate stands for, or null when it adds nothing. */
  function extraTarget(el, included) {
    if (el.closest && el.closest(INTERACTIVE)) return null; // already reachable through an interactive ancestor
    var ti = el.getAttribute('tabindex');
    if (ti !== null && parseInt(ti, 10) >= 0) return el;
    if (!pointer(el)) return null;
    // Climb while the parent is also pointer: the outermost pointer element is the click target.
    var target = el;
    for (var up = 0; up < 6; up++) {
      var parent = target.parentElement;
      if (!parent || parent === doc.body || parent === doc.documentElement) break;
      if (included.has(parent)) return null;
      if (!pointer(parent)) break;
      target = parent;
    }
    return target;
  }

  // Stable refs: reuse existing data-pa-ref, continue numbering after the highest ever issued in
  // this document. A re-rendered page drops the attributes; a reused number would then silently point
  // an old ref at a different element.
  var NEXT_REF = Symbol.for('pa.nextRef');
  var REF_META = Symbol.for('pa.refMeta');
  var nextRef = window[NEXT_REF] || 1;
  var existing = doc.querySelectorAll('[data-pa-ref]');
  for (var k = 0; k < existing.length; k++) {
    var n = parseInt((existing[k].getAttribute('data-pa-ref') || '').slice(1), 10);
    if (n >= nextRef) nextRef = n + 1;
  }

  function hasKeptAncestor(el) {
    for (var p = el.parentElement, d = 0; p && d < 8; p = p.parentElement, d++) {
      if (extraSet.has(p) && seen.has(p)) return true;
    }
    return false;
  }

  // Refs go only to elements a tap can reach. An element that is disabled, inert, ignores pointer
  // events or sits under a modal or a large overlay is still shown, without a ref and with the reason.
  // Small fixed bars (sticky header, cookie strip) do not count: an act scrolls its target to the
  // middle of the screen first, and reports a remaining cover itself.
  function nodeLabel(node) {
    var label = node.tagName.toLowerCase();
    var role = node.getAttribute('role');
    if (role) label = role;
    var name = clean(node.getAttribute('aria-label') || '', 40);
    if (!name) {
      var head = node.querySelector && node.querySelector('h1,h2,h3,[role=heading]');
      name = clean(head ? head.textContent : (node.textContent || '').slice(0, 200), 40);
    }
    return name ? label + ' "' + name + '"' : (node.id ? label + '#' + node.id : label);
  }

  function composedParent(node) {
    return node.parentElement || (node.getRootNode && node.getRootNode().host) || null;
  }

  function composedContains(outer, node) {
    for (var p = node; p; p = composedParent(p)) if (p === outer) return true;
    return false;
  }

  var modal = null;
  try {
    var openDialogs = doc.querySelectorAll('dialog[open]');
    for (var od = 0; od < openDialogs.length; od++) if (openDialogs[od].matches(':modal')) modal = openDialogs[od];
  } catch (e) { modal = null; }
  var modalLabel = modal ? nodeLabel(modal) : '';

  var viewArea = Math.max(1, window.innerWidth * window.innerHeight);
  var coverCache = new Map();
  /** The large overlay `hit` belongs to, or null when `hit` is only a small thing in the way. */
  function largeCover(hit, el) {
    if (coverCache.has(hit)) return coverCache.get(hit);
    var cover = hit;
    for (var p = hit, up = 0; p && p !== doc.body && p !== doc.documentElement && up < 12; p = composedParent(p), up++) {
      if (composedContains(p, el)) break;
      var pos = '';
      try { pos = window.getComputedStyle(p).position; } catch (e) { pos = ''; }
      if (pos === 'fixed' || pos === 'absolute' || pos === 'sticky') { cover = p; break; }
    }
    var r = cover.getBoundingClientRect();
    var w = Math.min(r.right, window.innerWidth) - Math.max(r.left, 0);
    var h = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
    var result = w > 0 && h > 0 && (w * h) / viewArea >= 0.5 ? cover : null;
    coverCache.set(hit, result);
    return result;
  }

  function blockedWhy(el, onScreen) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return 'disabled';
    if (el.closest && el.closest('[inert]')) return 'inert';
    if (modal && !composedContains(modal, el)) return 'covered by ' + modalLabel;
    var labelled = el.labels && el.labels.length > 0;
    var pe = '';
    try { pe = window.getComputedStyle(el).pointerEvents; } catch (e) { pe = ''; }
    if (pe === 'none' && !labelled) return 'ignores taps';
    if (!onScreen) return null;
    var r = el.getClientRects()[0] || el.getBoundingClientRect();
    var x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
    var hit = doc.elementFromPoint(x, y);
    if (!hit || hit === el || composedContains(el, hit) || composedContains(hit, el)) return null;
    var lab = hit.closest && hit.closest('label');
    if (lab && lab.control === el) return null;
    var cover = largeCover(hit, el);
    return cover ? 'covered by ' + nodeLabel(cover) : null;
  }

  var candidates = collect(scope, []);
  var interactiveSet = new Set(candidates);
  var extraSet = new Set();
  for (var x = 0; x < extraCandidates.length; x++) {
    var xt = extraTarget(extraCandidates[x], interactiveSet);
    if (xt && !interactiveSet.has(xt) && !extraSet.has(xt)) {
      extraSet.add(xt);
      candidates.push(xt);
    }
  }
  var elements = [];
  var seen = new Set();
  var entryOf = new Map();   // element -> its entry in `elements`
  var blockedOf = new Map(); // element -> { role, name, why, href } (shown without a ref)
  for (var c = 0; c < candidates.length; c++) {
    var el = candidates[c];
    if (seen.has(el) || blockedOf.has(el) || !visible(el)) continue;
    // An extra nested inside another kept extra adds nothing (a card and its title).
    if (extraSet.has(el) && hasKeptAncestor(el)) continue;
    var r = extraSet.has(el) && !el.getAttribute('role') ? 'clickable' : role(el);
    var name = clean(labelText(el), 80);
    var onScreen = inViewport(el);
    var why = blockedWhy(el, onScreen);
    if (why) {
      var blockedEntry = { role: r, name: name, why: why };
      if (r === 'link' && el.href) blockedEntry.href = clean(el.href, 200);
      blockedOf.set(el, blockedEntry);
      continue;
    }
    seen.add(el);
    var ref = el.getAttribute('data-pa-ref');
    if (!ref) {
      ref = 'e' + nextRef++;
      el.setAttribute('data-pa-ref', ref);
    }
    var entry = { ref: ref, role: r, name: name, inViewport: onScreen };
    entryOf.set(el, entry);
    var sensitive = isSensitive(el, name);
    if (sensitive) entry.sensitive = sensitive;
    if (r === 'textbox' || r === 'searchbox' || r === 'combobox' || r === 'slider') {
      var val = el.tagName === 'SELECT'
        ? (el.options[el.selectedIndex] || {}).text || ''
        : (el.isContentEditable ? el.innerText : el.value) || '';
      if (val) entry.value = sensitive ? '[REDACTED]' : maskValue(val);
      if (el.tagName === 'SELECT') {
        entry.options = Array.prototype.slice.call(el.options, 0, 20).map(function (o) { return clean(o.text, 40); });
      }
    }
    if (r === 'checkbox' || r === 'radio' || r === 'switch') {
      entry.checked = !!(el.checked || el.getAttribute('aria-checked') === 'true');
    }
    if (r === 'link' && el.href) entry.href = clean(el.href, 200);
    var type = (el.getAttribute('type') || '').toLowerCase();
    var formSubmit = el.form && (type === 'submit' || (el.tagName === 'BUTTON' && !type));
    if (formSubmit || ((r === 'button' || r === 'clickable') && COMMIT_NAME.test(name))) entry.risk = 'commit';
    elements.push(entry);
  }
  window[NEXT_REF] = nextRef;
  // What each ref was (role, name, which of its duplicates), so an act can find it again after the page
  // re-renders it (React and similar replace nodes and drop data-pa-ref).
  var refMeta = window[REF_META] || (window[REF_META] = {});
  var dupes = {};
  for (var m = 0; m < elements.length; m++) {
    var key = elements[m].role + '\u0000' + elements[m].name;
    var nth = dupes[key] || 0;
    dupes[key] = nth + 1;
    refMeta[elements[m].ref] = { role: elements[m].role, name: elements[m].name, nth: nth };
  }
  for (var q = 0; q < elements.length; q++) {
    var meta = refMeta[elements[q].ref];
    meta.count = dupes[meta.role + '\u0000' + meta.name];
  }
  elements.sort(function (a, b) { return (b.inViewport ? 1 : 0) - (a.inViewport ? 1 : 0); });
  var droppedElements = Math.max(0, elements.length - MAX_ELEMENTS);
  elements = elements.slice(0, MAX_ELEMENTS);

  var textMode = opts.mode === 'text';

  // Status banners (login errors, "saved", flash messages) often live outside <main>.
  var notices = [];
  var noticeEls = doc.querySelectorAll('[role=alert],[role=status],[aria-live=assertive],[aria-live=polite],.flash,.alert,.toast,.notice,#flash');
  for (var ni = 0; ni < noticeEls.length && notices.length < 5; ni++) {
    var nEl = noticeEls[ni];
    var nRect = nEl.getBoundingClientRect();
    if (!nRect.width || !nRect.height) continue;
    var nt = clean(nEl.innerText, 300).replace(/\s*[×✕✖]\s*$/, '');
    if (nt && notices.indexOf(nt) < 0 && !notices.some(function (x) { return x.indexOf(nt) >= 0 || nt.indexOf(x) >= 0; })) notices.push(nt);
  }

  var frames = [];
  var iframes = doc.querySelectorAll('iframe');
  for (var f = 0; f < iframes.length && frames.length < 10; f++) {
    var src = iframes[f].src || '';
    var cross = true;
    try { cross = !iframes[f].contentDocument; } catch (e) { cross = true; }
    frames.push({ url: clean(src, 200), crossOrigin: cross });
  }

  var authWall = elements.some(function (e) { return e.sensitive === 'password' || e.sensitive === 'otp'; }) ||
    frames.some(function (fr) { return /recaptcha|hcaptcha|turnstile|challenges\.cloudflare/i.test(fr.url); });

  // Where the viewport is, and which dialogs are open: the runtime turns this into one state line.
  var scroller = doc.scrollingElement || doc.documentElement;
  var dialogs = [];
  var dialogEls = doc.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]');
  for (var di = 0; di < dialogEls.length && dialogs.length < 3; di++) {
    var dEl = dialogEls[di];
    if (!visible(dEl)) continue;
    var nested = false;
    for (var dj = 0; dj < di; dj++) if (dialogEls[dj].contains(dEl)) nested = true;
    if (nested) continue;
    dialogs.push(nodeLabel(dEl));
  }
  var page = {
    scrollY: Math.max(0, Math.round(scroller ? scroller.scrollTop : 0)),
    viewportHeight: Math.round(window.innerHeight),
    height: Math.round(scroller ? scroller.scrollHeight : 0),
    dialogs: dialogs
  };

  if (textMode) {
    var main = scope === doc ? (doc.querySelector('main,[role=main],article') || doc.body) : scope;
    var plain = clean(main ? main.innerText : '', 0);
    return JSON.stringify({
      ok: true,
      snapshotId: 's' + Date.now().toString(36),
      url: location.href,
      title: clean(doc.title, 200),
      authWall: authWall,
      elements: elements,
      notices: notices,
      frames: frames,
      page: page,
      truncated: { elements: droppedElements, textChars: Math.max(0, plain.length - MAX_CHARS) },
      text: 'Page: ' + clean(doc.title, 120) + ' — ' + location.href + '\n\nText:\n' + plain.slice(0, MAX_CHARS)
    });
  }

  // The page as a tree, in document order. Node shapes (kept terse, the runtime renders them):
  //   { d, c, n }      container: landmark, dialog, form, list, table, iframe (c = role, n = its name)
  //   { d, e, h }      element with a ref (details are in `elements`, or inline in `i` past the cap)
  //   { d, x, h }      element a tap cannot reach: { role, name, why, href }
  //   { d, t, r, h }   text; r lists refs written inline as [e12: name]; h = heading level
  var INLINE_TAGS = { A: 1, ABBR: 1, B: 1, BDI: 1, BDO: 1, BIG: 1, CITE: 1, CODE: 1, DEL: 1, DFN: 1, EM: 1, FONT: 1,
    I: 1, IMG: 1, INS: 1, KBD: 1, LABEL: 1, MARK: 1, Q: 1, S: 1, SAMP: 1, SMALL: 1, SPAN: 1, STRIKE: 1, STRONG: 1,
    SUB: 1, SUP: 1, TIME: 1, TT: 1, U: 1, VAR: 1, WBR: 1, BUTTON: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1, SLOT: 1 };
  var COLLAPSED_MAX_CHARS = 60000;
  var COLLAPSED_MAX_PARTS = 400;
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, TITLE: 1, OPTION: 1,
    OPTGROUP: 1, DATALIST: 1, CAPTION: 1, SVG: 1, svg: 1, CANVAS: 1, VIDEO: 1, AUDIO: 1, OBJECT: 1, EMBED: 1, MAP: 1, SELECT: 1, TEXTAREA: 1 };
  var CONTAINER_TAGS = { NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo', ASIDE: 'complementary',
    FORM: 'form', DIALOG: 'dialog', UL: 'list', OL: 'list', TABLE: 'table', SEARCH: 'search' };
  var CONTAINER_ROLES = { navigation: 1, main: 1, banner: 1, contentinfo: 1, complementary: 1, form: 1, search: 1,
    dialog: 1, alertdialog: 1, menu: 1, menubar: 1, tablist: 1, tabpanel: 1, listbox: 1, list: 1, table: 1, grid: 1,
    region: 1, article: 1, feed: 1, toolbar: 1, radiogroup: 1, group: 1 };

  var keptIds = new Set(elements.map(function (e) { return e.ref; }));
  // Ancestors of anything shown as an element: such an element is not a leaf, its inside is walked.
  var holdsKept = new Set();
  function markAncestors(el) {
    for (var p = composedParent(el); p && !holdsKept.has(p); p = composedParent(p)) holdsKept.add(p);
  }
  entryOf.forEach(function (_v, el) { markAncestors(el); });
  blockedOf.forEach(function (_v, el) { markAncestors(el); });

  var tree = [];
  var treeChars = 0;
  var treeDropped = 0;
  var scanned = 0;
  function push(node) {
    var size = 12 + (node.t ? node.t.length : 0) + (node.n ? node.n.length : 0) + (node.x ? 60 + node.x.name.length : 0) +
      (node.i ? 200 : 0) + (node.r ? node.r.length * 6 : 0);
    if (tree.length >= TREE_MAX_NODES || treeChars + size > TREE_MAX_CHARS) { treeDropped++; return; }
    treeChars += size;
    tree.push(node);
  }

  function shown(el) {
    try {
      if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      var cs = window.getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    } catch (e) { return true; }
  }

  function containerOf(el) {
    var explicit = el.getAttribute('role');
    var aria = el.getAttribute('aria-label') || '';
    if (explicit) {
      if (!CONTAINER_ROLES[explicit]) return null;
      if ((explicit === 'region' || explicit === 'group') && !aria) return null;
      return { c: explicit, n: clean(aria, 60) };
    }
    var tag = el.tagName;
    // A section or article is worth a line only when the page names it.
    if (tag === 'SECTION' || tag === 'ARTICLE') return aria ? { c: tag === 'ARTICLE' ? 'article' : 'region', n: clean(aria, 60) } : null;
    if (tag === 'FIELDSET') {
      var legend = el.querySelector('legend');
      return { c: 'group', n: clean(aria || (legend ? legend.textContent : ''), 60) };
    }
    var c = CONTAINER_TAGS[tag];
    if (!c) return null;
    // Only the page's own header/footer are landmarks, not the ones inside articles and sections.
    if ((tag === 'HEADER' || tag === 'FOOTER') && el.closest('article,section,aside,main,nav')) return null;
    if (tag === 'TABLE' && el.getAttribute('role') === 'presentation') return null;
    var named = clean(aria, 60);
    if (!named && tag === 'TABLE' && el.caption) named = clean(el.caption.textContent, 60);
    return { c: c, n: named };
  }

  function headingLevel(el) {
    var m = /^H([1-6])$/.exec(el.tagName);
    if (m) return parseInt(m[1], 10);
    if (el.getAttribute('role') === 'heading') return Math.max(1, Math.min(6, parseInt(el.getAttribute('aria-level') || '2', 10) || 2));
    return 0;
  }

  // Inline content of the current block: strings, element entries and blocked entries, flushed
  // into nodes at every block boundary.
  var buf = [];
  var heading = 0;
  var mutedText = 0; // inside a <label> whose control is shown: the control already carries that text

  function emitText(d, text, refs, h) {
    while (text.length > TEXT_CHUNK) {
      var cut = text.lastIndexOf(' ', TEXT_CHUNK);
      // Never split an inline [e12: name] marker across two nodes.
      var open = text.lastIndexOf('[e', cut);
      if (open >= 0 && text.indexOf(']', open) > cut) cut = open;
      if (cut < TEXT_CHUNK / 2) cut = TEXT_CHUNK;
      emitText(d, text.slice(0, cut).trim(), refs, h);
      text = text.slice(cut).trim();
    }
    if (!text) return;
    var node = { d: d, t: text };
    if (refs && refs.length) {
      var mine = refs.filter(function (ref) { return text.indexOf('[' + ref + ':') >= 0; });
      if (mine.length) node.r = mine;
    }
    if (h) node.h = h;
    push(node);
  }

  function emitElement(d, part, h) {
    var node = { d: d };
    if (part.blocked) node.x = part.blocked;
    else {
      node.e = part.entry.ref;
      if (!keptIds.has(part.entry.ref)) node.i = part.entry;
    }
    if (h) node.h = h;
    push(node);
  }

  function flush(d, inlineAll) {
    if (!buf.length) return;
    var parts = [];
    var textLen = 0;
    var els = 0;
    for (var i = 0; i < buf.length; i++) {
      var tok = buf[i];
      if (typeof tok === 'string') {
        var last = parts[parts.length - 1];
        if (last && last.text !== undefined) last.text += tok; else parts.push({ text: tok });
      } else {
        parts.push(tok);
        els++;
      }
    }
    buf = [];
    for (var j = 0; j < parts.length; j++) {
      if (parts[j].text !== undefined) {
        parts[j].text = parts[j].text.replace(/\s+/g, ' ');
        textLen += parts[j].text.trim().length;
      }
    }
    var h = heading;
    if (!els) {
      emitText(d, parts.map(function (p) { return p.text; }).join('').trim(), null, h);
      return;
    }
    // Running text with links in it stays one line with inline refs; a row of controls is one
    // element per line (with its href, value and flags).
    if (inlineAll || (els > 0 && textLen >= 40 && textLen >= els * 12)) {
      var out = '';
      var refs = [];
      for (var k = 0; k < parts.length; k++) {
        var p = parts[k];
        if (p.text !== undefined) out += p.text;
        else if (p.blocked) out += p.blocked.name;
        else {
          out += '[' + p.entry.ref + ': ' + (clean(p.entry.name, 60) || p.entry.role) + ']';
          refs.push(p.entry.ref);
        }
      }
      out = out.replace(/\s+/g, ' ');
      // Empty cells leave runs of separators.
      if (inlineAll) out = out.replace(/(\s*\|\s*)+/g, ' | ').replace(/^\s*\|\s*/, '').replace(/\s*\|\s*$/, '');
      emitText(d, out.trim(), refs, h);
      return;
    }
    var names = parts.filter(function (p) { return p.text === undefined; })
      .map(function (p) { return ((p.entry || p.blocked).name || '').toLowerCase(); });
    for (var m = 0; m < parts.length; m++) {
      var part = parts[m];
      if (part.text === undefined) { emitElement(d, part, h); continue; }
      var piece = part.text.trim();
      // A label that only repeats the name of the control next to it adds nothing.
      var low = piece.toLowerCase().replace(/[\s:*|·•,-]+$/, '').replace(/^[\s:*|·•,-]+/, '');
      if (!low || names.some(function (nm) { return nm.indexOf(low) >= 0; })) continue;
      emitText(d, piece, null, h);
    }
  }

  function rowLike(tr) {
    if ((tr.textContent || '').length > 1500) return false;
    return !tr.querySelector('table,ul,ol,h1,h2,h3,h4,h5,h6,form');
  }

  // Text the page holds but does not show: collapsed sections (mobile Wikipedia, closed
  // <details>), hidden tabs and menus. Not part of the tree (nothing there can be acted on until
  // it is opened), but browser_find searches it and says it is collapsed.
  var collapsed = [];
  var collapsedChars = 0;
  var lastHeading = '';
  function noteHidden(node) {
    if (collapsedChars >= COLLAPSED_MAX_CHARS || collapsed.length >= COLLAPSED_MAX_PARTS) return;
    if (SKIP_TAGS[node.tagName]) return;
    var parts = [];
    var room = COLLAPSED_MAX_CHARS - collapsedChars;
    var seen = 0;
    try {
      var tw = doc.createTreeWalker(node, 4, null);
      for (var tn = tw.nextNode(); tn && seen < room; tn = tw.nextNode()) {
        var parent = tn.parentNode;
        if (parent && parent.nodeType === 1 && SKIP_TAGS[parent.tagName]) continue;
        parts.push(tn.nodeValue);
        seen += tn.nodeValue.length;
      }
    } catch (e) { return; }
    var text = clean(parts.join(' '));
    if (text.length < 2) return;
    text = text.slice(0, COLLAPSED_MAX_CHARS - collapsedChars);
    collapsedChars += text.length;
    var part = { t: text };
    if (lastHeading) part.h = lastHeading;
    collapsed.push(part);
  }

  function walkChildren(node, d, inline) {
    var kids = node.shadowRoot ? node.shadowRoot.childNodes
      : (node.tagName === 'SLOT' && node.assignedNodes ? node.assignedNodes({ flatten: true }) : node.childNodes);
    if (node.tagName === 'SLOT' && !kids.length) kids = node.childNodes;
    for (var i = 0; i < kids.length; i++) walk(kids[i], d, inline);
  }

  function walk(node, d, inline) {
    if (node.nodeType === 3) {
      var v = node.nodeValue || '';
      if (v) buf.push(/\S/.test(v) && !mutedText ? v : ' ');
      return;
    }
    if (node.nodeType !== 1) return;
    if (treeDropped > 0 || ++scanned > TREE_SCAN_CAP) { treeDropped++; return; }
    var tag = node.tagName;
    var entry = entryOf.get(node);
    var blocked = entry ? null : blockedOf.get(node);
    if (!entry && !blocked && SKIP_TAGS[tag]) return;
    if (tag === 'BR') { buf.push(' '); return; }
    if (!shown(node)) { noteHidden(node); return; }
    if (tag === 'IFRAME') {
      if (!inline) flush(d);
      push({ d: d, c: 'iframe', n: clean(node.src || node.title || '', 100) });
      return;
    }
    if (entry || blocked) {
      var tokenPart = entry ? { entry: entry } : { blocked: blocked };
      var leaf = !holdsKept.has(node) && (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' ||
        (node.textContent || '').replace(/\s+/g, ' ').length <= 120);
      if (leaf || inline) {
        buf.push(tokenPart);
        // Inside a row everything is one line; only walk in for the controls nested in this one.
        if (!leaf && holdsKept.has(node)) walkChildren(node, d, true);
        return;
      }
      flush(d);
      emitElement(d, tokenPart, 0);
      walkChildren(node, d + 1, false);
      flush(d + 1);
      return;
    }
    if (tag === 'IMG') {
      var alt = clean(node.getAttribute('alt') || '', 80);
      if (alt) buf.push(' ' + alt + ' ');
      return;
    }
    if (inline) {
      if (tag === 'TD' || tag === 'TH') buf.push(' | ');
      else if (!INLINE_TAGS[tag]) buf.push(' ');
      walkChildren(node, d, true);
      if (!INLINE_TAGS[tag]) buf.push(' ');
      return;
    }
    var level = headingLevel(node);
    if (level) {
      flush(d);
      heading = level;
      walkChildren(node, d, true);
      flush(d, false);
      heading = 0;
      lastHeading = clean(node.textContent, 80);
      return;
    }
    if (tag === 'TR' && rowLike(node)) {
      flush(d);
      walkChildren(node, d, true);
      // Drop the leading cell separator.
      for (var b = 0; b < buf.length; b++) {
        if (buf[b] === ' | ') { buf.splice(b, 1); break; }
        if (typeof buf[b] !== 'string' || /\S/.test(buf[b])) break;
      }
      flush(d, true);
      return;
    }
    var container = containerOf(node);
    if (container) {
      flush(d);
      var at = tree.length;
      var cNode = { d: d, c: container.c };
      if (container.n) cNode.n = container.n;
      push(cNode);
      var pushed = tree.length === at + 1;
      walkChildren(node, pushed ? d + 1 : d, false);
      flush(pushed ? d + 1 : d);
      // A container nothing was shown in says nothing.
      if (pushed && tree.length === at + 1) { tree.pop(); treeChars -= 12 + (cNode.n ? cNode.n.length : 0); }
      return;
    }
    if (tag === 'LABEL') {
      var control = node.control;
      var muted = !!control && (entryOf.has(control) || blockedOf.has(control));
      if (muted) mutedText++;
      walkChildren(node, d, false);
      if (muted) mutedText--;
      return;
    }
    if (INLINE_TAGS[tag]) { walkChildren(node, d, false); return; }
    flush(d);
    walkChildren(node, d, false);
    flush(d);
  }

  var treeRoot = scope === doc ? doc.body : scope;
  if (treeRoot) {
    walk(treeRoot, 0, false);
    flush(0);
  }

  return JSON.stringify({
    ok: true,
    snapshotId: 's' + Date.now().toString(36),
    url: location.href,
    title: clean(doc.title, 200),
    authWall: authWall,
    elements: elements,
    tree: tree,
    notices: notices,
    frames: frames,
    page: page,
    truncated: { elements: droppedElements, tree: treeDropped > 0 },
    collapsed: collapsed
  });
})