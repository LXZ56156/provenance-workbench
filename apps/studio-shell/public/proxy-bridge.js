(() => {
  'use strict';
  const curScript = document.currentScript;
  const targetPort = Number(curScript?.dataset?.port || 0);
  if (!targetPort) return;
  const PREFIX = '/proxy/' + targetPort;
  const ORIGIN = window.location.origin;
  window.__STUDIO_PROXY_PREFIX__ = PREFIX;
  window.__STUDIO_APP_PORT__ = targetPort;

  const rewritePath = raw => {
    if (typeof raw !== 'string') return raw;
    if (raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/proxy/')) {
      return PREFIX + raw;
    }
    return raw;
  };

  const rewriteUrlInput = input => {
    if (typeof input === 'string') return rewritePath(input);
    if (input instanceof URL) {
      if (input.origin === ORIGIN && !input.pathname.startsWith('/proxy/')) {
        return new URL(PREFIX + input.pathname + input.search + input.hash, ORIGIN);
      }
      return input;
    }
    if (typeof Request !== 'undefined' && input instanceof Request) {
      try {
        const u = new URL(input.url);
        if (u.origin === ORIGIN && !u.pathname.startsWith('/proxy/')) {
          return new Request(PREFIX + u.pathname + u.search + u.hash, input);
        }
      } catch { /* ignore */ }
    }
    return input;
  };

  // 1. fetch
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => origFetch(rewriteUrlInput(input), init);

  // 2. XMLHttpRequest
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype?.open) {
    const origXhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      return origXhrOpen.call(this, method, rewriteUrlInput(url), ...rest);
    };
  }

  // 3. EventSource (SSE)
  if (typeof window.EventSource === 'function') {
    const OrigEventSource = window.EventSource;
    window.EventSource = function (url, init) {
      return new OrigEventSource(rewriteUrlInput(url), init);
    };
    window.EventSource.prototype = OrigEventSource.prototype;
    Object.assign(window.EventSource, OrigEventSource);
  }

  // 4. history.pushState / replaceState (keep /proxy/<port> prefix intact)
  if (window.history) {
    for (const fnName of ['pushState', 'replaceState']) {
      const origFn = window.history[fnName];
      if (typeof origFn !== 'function') continue;
      window.history[fnName] = function (state, unused, url) {
        if (url != null && url !== '') {
          try {
            const u = new URL(String(url), window.location.href);
            if (u.origin === ORIGIN && !u.pathname.startsWith('/proxy/')) {
              return origFn.call(this, state, unused, PREFIX + u.pathname + u.search + u.hash);
            }
          } catch { /* fallback */ }
        }
        return origFn.call(this, state, unused, url);
      };
    }
  }

  // 5. Early capture-phase link guard ONLY before ui-kit.js mounts (prevents double-fire)
  document.addEventListener('click', e => {
    if (window.PikPakUI) return;
    const link = e.target && e.target.closest ? e.target.closest('a[data-svc-port]') : null;
    if (!link) return;
    const port = Number(link.dataset.svcPort);
    if (!port || e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    if (window.parent && window.parent !== window) {
      e.preventDefault();
      e.stopPropagation();
      const hrefVal = link.getAttribute('href') || link.href || '';
      window.parent.postMessage({ proto: 'studio-v2', type: 'nav:switch', payload: { port, url: hrefVal } }, ORIGIN);
    }
  }, true);

  // 6. Intercept HTMLImageElement.prototype.src, setAttribute, innerHTML & insertAdjacentHTML (zero-404 rewrite)
  const rewriteHtmlAttrs = raw => {
    if (typeof raw !== 'string') return raw;
    if (!raw.includes('/media/') && !raw.includes('/api/')) return raw;
    return raw.replace(
      /(\b(?:src|href|poster)\s*=\s*)(["'])\/(media|api)\//gi,
      '$1$2' + PREFIX + '/$3/',
    );
  };
  const innerHtmlDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  if (innerHtmlDesc && innerHtmlDesc.set && innerHtmlDesc.get) {
    Object.defineProperty(Element.prototype, 'innerHTML', {
      configurable: true,
      enumerable: true,
      get() { return innerHtmlDesc.get.call(this); },
      set(val) { innerHtmlDesc.set.call(this, rewriteHtmlAttrs(val)); },
    });
  }
  const origInsertAdjacentHTML = Element.prototype.insertAdjacentHTML;
  if (typeof origInsertAdjacentHTML === 'function') {
    Element.prototype.insertAdjacentHTML = function (position, text) {
      return origInsertAdjacentHTML.call(this, position, rewriteHtmlAttrs(text));
    };
  }
  const srcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (srcDesc && srcDesc.set && srcDesc.get) {
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      configurable: true,
      enumerable: true,
      get() { return srcDesc.get.call(this); },
      set(val) { srcDesc.set.call(this, rewritePath(String(val ?? ''))); },
    });
  }
  const origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (typeof name === 'string' && name.toLowerCase() === 'src' && this.tagName === 'IMG') {
      return origSetAttr.call(this, name, rewritePath(String(value ?? '')));
    }
    return origSetAttr.call(this, name, value);
  };
  const fixImgs = root => {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('img[src^="/api/"],img[src^="/media/"]').forEach(im => {
      const s = im.getAttribute('src');
      if (s && !s.startsWith('/proxy/')) origSetAttr.call(im, 'src', PREFIX + s);
    });
  };
  new MutationObserver(mutations => {
    for (const m of mutations) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'IMG') {
          const s = n.getAttribute('src');
          if (s && (s.startsWith('/api/') || s.startsWith('/media/')) && !s.startsWith('/proxy/')) {
            origSetAttr.call(n, 'src', PREFIX + s);
          }
        } else {
          fixImgs(n);
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
