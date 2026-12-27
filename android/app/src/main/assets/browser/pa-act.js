(function(opts) {
  const ref = opts.ref;
  const kind = opts.kind;
  const value = opts.value ?? '';
  const allowCommit = opts.allowCommit === true;
  const knownRef = opts.knownRef === true;
  const text = typeof opts.text === 'string' ? opts.text : '';
  // Page-clock mark: the executor waits only for requests started after it.
  const mark = performance.now();

  const COMMIT_NAME = /\b(buy|pay|order|checkout|purchase|send|post|publish|delete|remove|transfer|confirm|submit|subscribe|book|reserve|sign.?up)\b/i;

  function findElement(ref) {
    function search(root) {
      const el = root.querySelector('[data-pa-ref="' + ref + '"]');
      if (el) return el;
      for (const child of root.querySelectorAll('*')) {
        if (child.shadowRoot) {
          const found = search(child.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }
    return search(document);
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    return !(style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0');
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
  }

  /** Where a tap lands: a link wrapped across lines is tapped on its first line, not the gap between. */
  function clickRect(el) {
    const rects = el.getClientRects();
    return rects.length > 1 ? rects[0] : el.getBoundingClientRect();
  }

  /** Short description of a node for the model: <tag#id.class> "text" [ref]. */
  function nodeLabel(node) {
    const target = clickTarget(node);
    const id = target.id ? '#' + target.id : '';
    const cls = typeof target.className === 'string' && target.className.trim()
      ? '.' + target.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    const name = textOf(target).slice(0, 40);
    return '<' + target.tagName.toLowerCase() + id + cls + '>' + (name ? ' "' + name + '"' : '') + ' [' + ensureRef(target) + ']';
  }

  /**
   * Why the element cannot take this action, or null when it can (Playwright-style actionability:
   * attached, visible, enabled, and for pointer actions the click point lands on it).
   */
  function blockReason(el, pointer) {
    if (!el.isConnected) return { reason: 'it is no longer on the page' };
    if (!isVisible(el)) return { reason: 'it is not visible' };
    if (el.disabled || el.getAttribute('aria-disabled') === 'true' || (el.closest && el.closest('fieldset[disabled]'))) {
      return { reason: 'it is not enabled (disabled)' };
    }
    // Scroll first, then measure: the hit test must use the post-scroll position. 'instant' because
    // 'auto' follows the page's CSS: under `scroll-behavior: smooth` the scroll would only start here.
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    if (!pointer) return null;
    const rect = clickRect(el);
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    if (centerX < 0 || centerY < 0 || centerX >= window.innerWidth || centerY >= window.innerHeight) {
      return { reason: 'it could not be scrolled into view' };
    }
    const hit = document.elementFromPoint(centerX, centerY);
    if (!hit) return { reason: 'nothing on the page receives clicks at its position' };
    if (hit === el || el.contains(hit)) return null;
    // Inside an open shadow root the document-level hit test reports the host.
    const root = el.getRootNode();
    if (root !== document && root.host != null && root.host.contains(hit)) return null;
    // A label for this control receives the click on its behalf.
    if (hit.closest && hit.closest('label') && hit.closest('label').control === el) return null;
    const blocker = nodeLabel(hit);
    return {
      reason: 'it is covered by ' + blocker + ' at its click point, so a tap would land there. ' +
        'Dismiss or act on that element first (often a dialog, banner or sticky header)',
      blocker,
    };
  }

  // --- Finding a ref again after the page re-rendered it (same role and name as the snapshot saw). ---
  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[contenteditable="true"],[onclick],' +
    '[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],' +
    '[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider]';

  function clean(s, max) {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return max && s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  // Same role and accessible-name rules as pa-snapshot.js, so names compare equal.
  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio') return t;
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
      if (t === 'search') return 'searchbox';
      if (t === 'range') return 'slider';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return 'button';
  }

  function labelOf(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria;
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const parts = by.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent : ''; });
      if (parts.join('').trim()) return parts.join(' ');
    }
    if (el.id) {
      try {
        const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lab) return lab.textContent;
      } catch (e) { /* ignore */ }
    }
    const wrap = el.closest && el.closest('label');
    if (wrap) return wrap.textContent;
    return el.getAttribute('placeholder') || el.getAttribute('alt') || el.getAttribute('title') ||
      (el.tagName === 'INPUT' ? el.value && /^(submit|button)$/i.test(el.type) ? el.value : el.name : '') ||
      el.innerText || el.textContent || '';
  }

  /**
   * The element a stale ref stood for: the one element with the same role and name, or the same
   * position among duplicates when the page still has exactly as many as the snapshot saw.
   */
  function refind(meta) {
    const clickable = meta.role === 'clickable';
    const nodes = document.querySelectorAll(clickable ? '*' : INTERACTIVE);
    const probe = meta.name.replace(/…$/, '').slice(0, 24);
    const matches = [];
    const cap = Math.min(nodes.length, 8000);
    for (let i = 0; i < cap; i++) {
      const el = nodes[i];
      if (probe && (el.textContent || '').indexOf(probe) < 0 && (el.getAttribute('aria-label') || '').indexOf(probe) < 0 &&
          (el.getAttribute('placeholder') || '').indexOf(probe) < 0 && (el.getAttribute('title') || '').indexOf(probe) < 0 &&
          (el.value || '').indexOf(probe) < 0) continue;
      if (clean(labelOf(el), 80) !== meta.name) continue;
      if (clickable ? (el.closest(INTERACTIVE) || el.getAttribute('role')) : roleOf(el) !== meta.role) continue;
      if (!isVisible(el) || el.disabled) continue;
      matches.push(el);
    }
    // A clickable card and its inner text both match: keep the outermost.
    const pool = clickable ? matches.filter((a) => !matches.some((b) => b !== a && b.contains(a))) : matches;
    if (pool.length === 1) return { el: pool[0] };
    if (pool.length > 1 && pool.length === meta.count && meta.nth < pool.length) return { el: pool[meta.nth], byPosition: true };
    return { count: pool.length };
  }

  // Click by visible text (no ref needed). Exact match first, then case-insensitive
  // contains; prefers in-viewport and the most specific (innermost clickable) match.
  const CLICKABLE = 'a[href],button,input[type=submit],input[type=button],input[type=reset],input[type=checkbox],input[type=radio],' +
    'summary,label,[onclick],[tabindex],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch]';

  function norm(s) { return (s || '').replace(/\s+/g, ' ').trim(); }

  function textOf(el) {
    const own = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') ||
      (el.tagName === 'INPUT' ? el.value : '') || el.innerText || el.textContent || '';
    return norm(own);
  }

  /** The element a text match should click: its nearest clickable ancestor, else itself. */
  function clickTarget(el) {
    const c = el.closest(CLICKABLE);
    if (c) return c;
    let t = el;
    for (let up = 0; up < 6 && t.parentElement; up++) {
      try { if (window.getComputedStyle(t.parentElement).cursor !== 'pointer') break; } catch (e) { break; }
      t = t.parentElement;
    }
    return t;
  }

  function findByText(needle) {
    const want = norm(needle);
    const wantLower = want.toLowerCase();
    if (!want) return { error: 'INVALID_ARGUMENTS' };
    const exact = [];
    const partial = [];
    const seen = new Set();
    const nodes = document.body ? document.body.querySelectorAll('*') : [];
    const cap = Math.min(nodes.length, 8000);
    for (let i = 0; i < cap; i++) {
      const el = nodes[i];
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'HEAD') continue;
      const t = textOf(el);
      if (!t || t.length > 300) continue;
      const lower = t.toLowerCase();
      const isExact = t === want || lower === wantLower;
      if (!isExact && lower.indexOf(wantLower) < 0) continue;
      if (!isVisible(el)) continue;
      const target = clickTarget(el);
      if (seen.has(target)) continue;
      seen.add(target);
      (isExact ? exact : partial).push(target);
    }
    let pool = exact.length ? exact : partial;
    // Drop matches that contain another match (keep the innermost clickable).
    pool = pool.filter((a) => !pool.some((b) => b !== a && a.contains(b)));
    // Real controls (buttons, links, inputs, ARIA roles) beat headings and paragraphs that merely
    // contain the same words: "Check" should press "Check Ban Status", not the page title.
    const controls = pool.filter((a) => a.matches && a.matches(CLICKABLE));
    if (controls.length) pool = controls;
    const visibleNow = pool.filter(inViewport);
    if (visibleNow.length === 1) return { el: visibleNow[0] };
    if (pool.length === 1) return { el: pool[0] };
    if (pool.length === 0) return { error: 'TEXT_NOT_FOUND' };
    return { error: 'AMBIGUOUS_TEXT', candidates: (visibleNow.length ? visibleNow : pool).slice(0, 8) };
  }

  /** Give an element a stable data-pa-ref (same numbering as the snapshot) and return it. */
  function ensureRef(el) {
    let r = el.getAttribute('data-pa-ref');
    if (r) return r;
    // Share the snapshot's counter so a number is never issued twice in one document.
    const NEXT_REF = Symbol.for('pa.nextRef');
    let next = window[NEXT_REF] || 1;
    for (const e of document.querySelectorAll('[data-pa-ref]')) {
      const n = parseInt((e.getAttribute('data-pa-ref') || '').slice(1), 10);
      if (n >= next) next = n + 1;
    }
    r = 'e' + next;
    window[NEXT_REF] = next + 1;
    el.setAttribute('data-pa-ref', r);
    return r;
  }

  function describe(el) {
    return { ref: ensureRef(el), role: el.getAttribute('role') || el.tagName.toLowerCase(), name: textOf(el).slice(0, 80), inViewport: inViewport(el) };
  }

  function computeRiskAndSensitive(el) {
    const tag = el.tagName.toLowerCase();
    const type = (el.type || '').toLowerCase();
    const role = el.getAttribute('role') || '';
    const name = (el.getAttribute('aria-label') || el.getAttribute('name') || el.textContent || '').toLowerCase();
    const sensitive = /password|cc-|credit.?card|otp|one.?time|secret|pin|cvv|security.?code/.test(name) ||
                      type === 'password' ||
                      el.hasAttribute('autocomplete') && /cc-|one-time-code|otp/.test(el.getAttribute('autocomplete') || '');
    let risk = 'low';
    // Script-driven clickables (divs, spans, cards) named like a commit still ask first.
    const ownName = norm(el.getAttribute('aria-label') || el.innerText || '').slice(0, 80);
    const isLink = tag === 'a' && el.hasAttribute('href');
    if (kind === 'click' && !isLink && COMMIT_NAME.test(ownName)) risk = 'commit';
    // A submit button only commits something when it belongs to a form. HTML makes every <button>
    // type=submit by default, so without the form check every accordion, tab and menu button on the
    // web asked for approval.
    const submitsForm = (tag === 'button' || tag === 'input') && type === 'submit' && !!el.form;
    if (kind === 'click' && (tag === 'form' || submitsForm ||
        (role === 'button' && /submit|confirm|pay|buy|purchase|checkout|complete|place.?order/.test(name)))) {
      risk = 'commit';
    }
    return { sensitive, risk };
  }

  // A click on a same-tab link to another document: the executor waits for that page to load.
  function followsLink(el) {
    const a = el.closest('a[href]');
    if (!a || a.hasAttribute('download')) return false;
    const target = (a.getAttribute('target') || '').toLowerCase();
    if (target && target !== '_self' && target !== '_top' && target !== '_parent') return false;
    let url;
    try { url = new URL(a.href, location.href); } catch (e) { return false; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return url.href.split('#')[0] !== location.href.split('#')[0];
  }

  function findElementInForm(el) {
    let form = el.closest('form');
    if (!form) {
      form = document.createElement('form');
      form.style.display = 'none';
      document.body.appendChild(form);
      el.setAttribute('form', '');
    }
    return form;
  }

  /** Nearest scrollable box around el (itself included), else null for the page. */
  function scrollBox(start) {
    for (let n = start; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      let cs;
      try { cs = window.getComputedStyle(n); } catch (e) { break; }
      if (/(auto|scroll|overlay)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 1) return n;
    }
    return null;
  }

  /**
   * Scroll the page, or the box around the element. value: "down"/"up" (most of a screen),
   * "top"/"bottom", pixels ("600", "-300", "600px") or screens ("2 pages", "-0.5 pages").
   */
  function scroll(target) {
    const box = target ? scrollBox(target) : null;
    const root = document.scrollingElement || document.documentElement;
    const viewH = box ? box.clientHeight : window.innerHeight;
    const pos = () => (box ? box.scrollTop : window.scrollY);
    const max = Math.max(0, box ? box.scrollHeight - box.clientHeight : root.scrollHeight - window.innerHeight);
    const before = pos();
    const v = String(value || 'down').trim().toLowerCase();
    let delta;
    let m;
    if (v === 'down') delta = viewH * 0.8;
    else if (v === 'up') delta = -viewH * 0.8;
    else if (v === 'top') delta = -before;
    else if (v === 'bottom') delta = max - before;
    else if ((m = /^(-?\d+(?:\.\d+)?)\s*(?:px)?$/.exec(v))) delta = parseFloat(m[1]);
    else if ((m = /^(-?\d+(?:\.\d+)?)\s*(?:pages?|screens?)$/.exec(v))) delta = parseFloat(m[1]) * viewH * 0.9;
    else {
      return JSON.stringify({ ok: false, error: 'INVALID_ARGUMENTS',
        detail: 'scroll value must be "down", "up", "top", "bottom", pixels like "600" or "-300", or screens like "2 pages"' });
    }
    // 'instant', not 'auto': a page with `scroll-behavior: smooth` would animate and report no movement.
    if (box) box.scrollBy({ top: delta, behavior: 'instant' });
    else window.scrollBy({ top: delta, behavior: 'instant' });
    const after = pos();
    const where = box ? nodeLabel(box) : 'page';
    return JSON.stringify({ ok: true, kind: 'scroll', ref: target ? ensureRef(target) : undefined, name: target ? textOf(target).slice(0, 80) : 'page',
      refound: null, mark,
      scroll: { target: where, from: Math.round(before), to: Math.round(after), max: Math.round(max),
        atTop: after <= 1, atEnd: after >= max - 1 } });
  }

  let el = null;
  let refound = null;
  if (ref) {
    el = findElement(ref);
    if (!el) {
      const metaMap = window[Symbol.for('pa.refMeta')] || {};
      const meta = metaMap[ref];
      if (!meta) {
        return JSON.stringify({ ok: false, error: knownRef ? 'STALE_REF' : 'REF_NOT_FOUND',
          detail: ref + ' is not on this page (it navigated or was replaced since that snapshot)' });
      }
      const found = refind(meta);
      if (!found.el) {
        return JSON.stringify({ ok: false, error: 'STALE_REF', detail: found.count
          ? ref + ' (' + meta.role + ' "' + meta.name + '") was re-rendered and ' + found.count + ' elements now match it'
          : ref + ' (' + meta.role + ' "' + meta.name + '") is no longer on the page' });
      }
      el = found.el;
      el.setAttribute('data-pa-ref', ref);
      refound = found.byPosition ? 'position' : 'name';
    }
  } else if (kind === 'scroll' && !text) {
    // No target: scroll the page.
  } else if (text) {
    const found = findByText(text);
    if (!found.el) {
      const out = { ok: false, error: found.error };
      if (found.candidates) out.candidates = found.candidates.map(describe);
      return JSON.stringify(out);
    }
    el = found.el;
  } else {
    return JSON.stringify({ ok: false, error: 'INVALID_ARGUMENTS' });
  }
  if (kind === 'scroll') return scroll(el);

  const resolvedRef = ref || ensureRef(el);
  const resolvedName = textOf(el).slice(0, 80);

  // Pointer actions need the click point on the element; typing and choosing only need it usable.
  const blocked = blockReason(el, kind === 'click' || kind === 'check');
  if (blocked) {
    // A link that cannot be tapped can still be opened by its address.
    const link = el.closest ? el.closest('a[href]') : null;
    return JSON.stringify({
      ok: false, error: 'NOT_INTERACTABLE', ref: resolvedRef, name: resolvedName, detail: blocked.reason, blocker: blocked.blocker,
      href: link && /^https?:/i.test(link.href) ? link.href.slice(0, 500) : undefined,
    });
  }

  const { sensitive, risk } = computeRiskAndSensitive(el);
  if (kind === 'fill' && sensitive) {
    return JSON.stringify({ ok: false, error: 'SENSITIVE_FIELD' });
  }
  // Commits are what the risk check found (form submits, buy/pay/send/delete-style controls) and Enter
  // in a form field. Ordinary buttons (tabs, accordions, menus, "Check") click without asking.
  const isCommitAction = risk === 'commit' || (kind === 'press' && value === 'Enter' && !!(el.form || el.closest('form')));
  // A commit goes to the owner for approval of the element the agent saw. A ref found again only by
  // its role and name may be a different element (after a submit, the next page's "Submit"), so a
  // commit needs a ref that is still on the page: report it stale instead of asking.
  if (isCommitAction && refound) {
    return JSON.stringify({ ok: false, error: 'STALE_REF', ref: resolvedRef, name: resolvedName,
      detail: ref + ' ("' + resolvedName + '") is not on the page any more (the page changed since that snapshot, ' +
        'for example after a submit); a similar element is there now, but a commit needs a ref from the latest snapshot' });
  }
  if (isCommitAction && !allowCommit) {
    return JSON.stringify({ ok: false, error: 'COMMIT_REQUIRES_APPROVAL', ref: resolvedRef, name: resolvedName });
  }

  try {
    switch (kind) {
      case 'click': {
        el.focus();
        const rect = clickRect(el);
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const eventInit = { bubbles: true, cancelable: true, view: window, clientX: centerX, clientY: centerY };
        el.dispatchEvent(new PointerEvent('pointerdown', eventInit));
        el.dispatchEvent(new MouseEvent('mousedown', eventInit));
        el.dispatchEvent(new PointerEvent('pointerup', eventInit));
        el.dispatchEvent(new MouseEvent('mouseup', eventInit));
        el.click();
        break;
      }
      case 'fill': {
        const tag = el.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea') {
          const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
          if (descriptor && descriptor.set) {
            descriptor.set.call(el, value);
          } else {
            el.value = value;
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (el.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          document.execCommand('insertText', false, value);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          el.textContent = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        break;
      }
      case 'select': {
        if (el.tagName.toLowerCase() !== 'select') {
          return JSON.stringify({ ok: false, error: 'INVALID_ARGUMENTS' });
        }
        let matched = false;
        for (const opt of el.options) {
          if (opt.text === value) { el.selectedIndex = opt.index; matched = true; break; }
        }
        if (!matched) {
          for (const opt of el.options) {
            if (opt.value === value) { el.selectedIndex = opt.index; matched = true; break; }
          }
        }
        if (!matched) {
          for (const opt of el.options) {
            if (opt.text.toLowerCase() === value.toLowerCase()) { el.selectedIndex = opt.index; matched = true; break; }
          }
        }
        if (!matched) {
          return JSON.stringify({ ok: false, error: 'INVALID_ARGUMENTS' });
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        break;
      }
      case 'check': {
        const target = value === 'true' ? true : value === 'false' ? false : !el.checked;
        if (el.checked !== target) {
          el.checked = target;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        break;
      }
      case 'press': {
        const allowed = ['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace'];
        if (!allowed.includes(value)) {
          return JSON.stringify({ ok: false, error: 'INVALID_ARGUMENTS' });
        }
        el.focus();
        const eventInit = { key: value, code: value, bubbles: true, cancelable: true };
        el.dispatchEvent(new KeyboardEvent('keydown', eventInit));
        el.dispatchEvent(new KeyboardEvent('keyup', eventInit));
        if (value === 'Enter') {
          const form = el.closest('form');
          if (form && allowCommit) {
            form.requestSubmit();
          }
        }
        break;
      }
      default:
        return JSON.stringify({ ok: false, error: 'UNSUPPORTED_ACTION' });
    }
    return JSON.stringify({ ok: true, ref: resolvedRef, name: resolvedName, kind, commit: isCommitAction, byText: !ref,
      navigates: kind === 'click' && followsLink(el), refound, mark });
  } catch (e) {
    return JSON.stringify({ ok: false, error: 'SNAPSHOT_FAILED' });
  }
})