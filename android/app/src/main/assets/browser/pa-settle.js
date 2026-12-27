// Page-quiet tracker for act/wait. Injected at document start where the WebView supports it (so a
// page's own fetch/XHR wrappers see ours), else after load. Idempotent per document.
(function() {
  const SYM = Symbol.for('pa.settle');
  if (window[SYM]) return;
  window[SYM] = true;

  const state = {
    lastMutation: performance.now(),
    // Last same-document URL change (pushState/replaceState/popstate/hashchange).
    navAt: 0,
    inflight: 0,
    // In-flight requests by start time, so an act waits only for requests it caused.
    starts: new Map(),
    nextId: 1,
    originalFetch: window.fetch,
    originalXHRSend: XMLHttpRequest.prototype.send,
  };

  function begin() {
    const id = state.nextId++;
    state.inflight++;
    state.starts.set(id, performance.now());
    return id;
  }

  function end(id) {
    if (!state.starts.delete(id)) return;
    state.inflight--;
  }

  function wrapFetch() {
    if (typeof state.originalFetch !== 'function') return;
    window.fetch = function(input, init) {
      const id = begin();
      let promise;
      try {
        promise = state.originalFetch.apply(this, arguments);
      } catch (e) {
        end(id);
        throw e;
      }
      promise.then(() => end(id), () => end(id));
      return promise;
    };
  }

  function wrapXHR() {
    XMLHttpRequest.prototype.send = function(...args) {
      const id = begin();
      this.addEventListener('loadend', () => end(id), { once: true });
      try {
        return state.originalXHRSend.apply(this, args);
      } catch (e) {
        end(id);
        throw e;
      }
    };
  }

  function wrapHistory() {
    for (const name of ['pushState', 'replaceState']) {
      const original = history[name];
      if (typeof original !== 'function') continue;
      history[name] = function() {
        const out = original.apply(this, arguments);
        state.navAt = performance.now();
        return out;
      };
    }
    const mark = () => { state.navAt = performance.now(); };
    window.addEventListener('popstate', mark);
    window.addEventListener('hashchange', mark);
  }

  function observe() {
    const observer = new MutationObserver(() => { state.lastMutation = performance.now(); });
    observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  }

  wrapFetch();
  wrapXHR();
  wrapHistory();
  observe();

  // Requests stuck longer than this (long polls, streams) do not hold an act back.
  const STUCK_MS = 5000;

  const api = Object.freeze(Object.create(null, {
    quietMs: { get: () => performance.now() - state.lastMutation },
    inflight: { get: () => state.inflight },
    now: { get: () => performance.now() },
    /** The page changed after its last same-document URL change (false while new content is pending). */
    mutatedSinceNav: { get: () => state.lastMutation > state.navAt },
    /** In-flight requests started at or after `since` (a performance.now() mark), ignoring stuck ones. */
    pending: {
      value: (since) => {
        const now = performance.now();
        // A new document restarts the clock: a mark from the old one is in the future here.
        const from = typeof since === 'number' && since <= now ? since : 0;
        let n = 0;
        for (const start of state.starts.values()) {
          if (start >= from && now - start < STUCK_MS) n++;
        }
        return n;
      },
    },
  }));

  Object.defineProperty(window, '__paSettle', { value: api, enumerable: false, configurable: false });
})();
