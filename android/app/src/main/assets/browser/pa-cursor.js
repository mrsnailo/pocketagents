// Agent cursor for the live view. Evaluated as (function (opts) { ... })(OPTS) before an act, only
// while the owner is watching. Glides a cursor to the target with a short step label, then taps with a
// ripple (typing glows the field, scrolling shows an arrow). Drawn in a closed shadow root with
// pointer-events:none, so it never changes the page's layout, styles or hit testing.
// Returns the target's short name (for the live view's step line), or null.
(function (opts) {
  'use strict';
  var BRAND = '#0f6b58';
  var GLIDE_MS = 380;
  var HIDE_AFTER_MS = 2600;
  var ROOT_ID = '__pa_cursor';
  var STATE = Symbol.for('pa.cursor');

  function norm(s) { return (s || '').replace(/\s+/g, ' ').trim(); }

  function nameOf(el) {
    return norm(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText ||
      el.getAttribute('title') || el.getAttribute('name') || '').slice(0, 40);
  }

  function findTarget() {
    if (opts.ref) return document.querySelector('[data-pa-ref="' + opts.ref + '"]');
    if (opts.text) {
      var want = norm(opts.text).toLowerCase();
      var nodes = document.querySelectorAll('a,button,[role=button],[role=link],[role=tab],input[type=submit],summary,label');
      for (var i = 0; i < nodes.length && i < 3000; i++) {
        if (norm(nodes[i].innerText || nodes[i].value || '').toLowerCase() === want) return nodes[i];
      }
    }
    return null;
  }

  function ui() {
    var st = window[STATE];
    if (st && st.host.isConnected) return st;
    var host = document.createElement('div');
    host.id = ROOT_ID;
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    var root = host.attachShadow({ mode: 'closed' });
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var ease = reduce ? 'none' : 'transform ' + GLIDE_MS + 'ms cubic-bezier(.2,0,0,1), opacity 200ms';
    root.innerHTML =
      '<style>' +
      '.c{position:fixed;left:0;top:0;transition:' + ease + ';opacity:0;will-change:transform}' +
      '.c svg{display:block;width:22px;height:22px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))}' +
      '.l{position:absolute;left:8px;top:26px;white-space:nowrap;max-width:60vw;overflow:hidden;text-overflow:ellipsis;' +
      'padding:3px 8px;border-radius:999px;background:' + BRAND + ';color:#fff;font:600 11px/16px system-ui,sans-serif;' +
      'box-shadow:0 1px 3px rgba(0,0,0,.3)}' +
      '.r{position:fixed;left:0;top:0;width:28px;height:28px;margin:-14px 0 0 -14px;border-radius:50%;border:2px solid ' + BRAND + ';opacity:0}' +
      '.r.go{animation:' + (reduce ? 'none' : 'rip 520ms ease-out') + '}' +
      '@keyframes rip{0%{opacity:.9;transform:scale(.4)}100%{opacity:0;transform:scale(1.7)}}' +
      '.g{position:fixed;border-radius:8px;box-shadow:0 0 0 3px ' + BRAND + '66;opacity:0;transition:opacity 200ms}' +
      '</style>' +
      '<div class="g"></div><div class="r"></div>' +
      '<div class="c"><svg viewBox="0 0 24 24"><path d="M4 2l15 10.5-6.6 1.3 3.9 7.4-2.7 1.4-3.9-7.4L4 20z" ' +
      'fill="#1f1f1f" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><span class="l"></span></div>';
    (document.body || document.documentElement).appendChild(host);
    st = {
      host: host,
      cursor: root.querySelector('.c'),
      label: root.querySelector('.l'),
      ripple: root.querySelector('.r'),
      glow: root.querySelector('.g'),
      x: window.innerWidth * 0.6,
      y: window.innerHeight * 0.75,
      timer: 0,
    };
    st.cursor.style.transform = 'translate(' + st.x + 'px,' + st.y + 'px)';
    window[STATE] = st;
    return st;
  }

  try {
    var st = ui();
    var el = findTarget();
    var kind = opts.kind || 'click';
    var name = el ? nameOf(el) : null;
    var x = st.x;
    var y = st.y;
    if (el) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      // A link that wraps across lines: aim at its first line, not the gap between them.
      var rects = el.getClientRects();
      var r = rects.length > 1 ? rects[0] : el.getBoundingClientRect();
      // Arrow tip at the click point (the tip sits 4px in, 2px down in the 22px icon).
      x = r.left + r.width / 2 - 4;
      y = r.top + r.height / 2 - 2;
      if (kind === 'fill' || kind === 'select' || kind === 'press') {
        st.glow.style.left = r.left - 2 + 'px';
        st.glow.style.top = r.top - 2 + 'px';
        st.glow.style.width = r.width + 4 + 'px';
        st.glow.style.height = r.height + 4 + 'px';
        st.glow.style.opacity = '1';
      }
    } else if (kind === 'scroll') {
      x = window.innerWidth / 2;
      y = window.innerHeight / 2;
    }
    // "Click “41 comments”", "Type into “Search”", "Scroll down".
    var label = opts.verb ? (name && kind !== 'scroll' ? opts.verb + ' \u201c' + name + '\u201d' : opts.verb) : '';
    st.label.textContent = label;
    st.label.style.display = label ? '' : 'none';
    st.cursor.style.opacity = '1';
    st.cursor.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    st.x = x;
    st.y = y;
    clearTimeout(st.timer);
    setTimeout(function () {
      if (kind === 'click' || kind === 'check') {
        st.ripple.style.left = x + 4 + 'px';
        st.ripple.style.top = y + 2 + 'px';
        st.ripple.classList.remove('go');
        void st.ripple.offsetWidth; // restart the animation
        st.ripple.classList.add('go');
      }
    }, GLIDE_MS);
    st.timer = setTimeout(function () {
      st.cursor.style.opacity = '0';
      st.glow.style.opacity = '0';
    }, HIDE_AFTER_MS);
    return name;
  } catch (e) {
    return null;
  }
})
