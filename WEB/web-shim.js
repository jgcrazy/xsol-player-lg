// Browser-only shim, loaded before js/app.js — and inside every same-origin
// Worker (the page wraps them so this file loads first). IPTV servers send no
// CORS headers and often serve plain http, so every cross-origin request is
// rerouted through this site's /proxy/ (see serve.mjs). The app is unchanged.
(function () {
  'use strict';

  function proxied(url) {
    var u;
    try { u = new URL(String(url), location.href); } catch (e) { return url; }
    if (u.origin === location.origin || (u.protocol !== 'http:' && u.protocol !== 'https:')) return url;
    return location.origin + '/proxy/' + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search;
  }

  var nativeFetch = self.fetch;
  self.fetch = function (input, init) {
    if (typeof Request !== 'undefined' && input instanceof Request) {
      var target = proxied(input.url);
      return nativeFetch.call(this, target === input.url ? input : new Request(target, input), init);
    }
    return nativeFetch.call(this, proxied(input), init);
  };

  var nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = proxied(url);
    return nativeOpen.apply(this, args);
  };

  if (typeof document === 'undefined') return; // worker scope: fetch/XHR only

  // Same-origin workers (app-worker.js) fetch playlists themselves; boot them
  // from a blob that loads this shim ahead of the real script.
  var NativeWorker = self.Worker;
  if (NativeWorker) {
    var shimUrl = new URL('js/web-shim.js', location.href).href;
    self.Worker = function (url, opts) {
      var abs;
      try { abs = new URL(String(url), location.href); } catch (e) { return new NativeWorker(url, opts); }
      if (abs.origin !== location.origin) return new NativeWorker(url, opts);
      var boot = 'importScripts(' + JSON.stringify(shimUrl) + ',' + JSON.stringify(abs.href) + ');';
      return new NativeWorker(URL.createObjectURL(new Blob([boot], { type: 'text/javascript' })), opts);
    };
    self.Worker.prototype = NativeWorker.prototype;
  }

  // Direct playback (VOD mp4) sets video.src / <source src> without fetch.
  [HTMLMediaElement.prototype, HTMLSourceElement.prototype].forEach(function (proto) {
    var desc = Object.getOwnPropertyDescriptor(proto, 'src');
    Object.defineProperty(proto, 'src', {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set: function (value) { desc.set.call(this, value ? proxied(value) : value); },
    });
  });

  // Desktop browsers handle full animations easily; the app's device-safe
  // default is 'reduced' (jumpy scrolling). Seed 'full' once, only when the
  // viewer never picked a mode in Settings (their choice always wins).
  try {
    if (localStorage.getItem('iptv_animation_mode') === null) {
      localStorage.setItem('iptv_animation_mode', '"full"');
    }
  } catch (e) { /* storage may be blocked; the app falls back on its own */ }

  // In a window shorter than the 1080px stage the browser scrolls the whole
  // document on focus moves, sliding content under the viewport-fixed tab
  // bar. Pin the document instead: the bar stays put and visible, lists keep
  // scrolling internally, and only the stage's bottom strip stays outside a
  // short window (fullscreen shows it all).
  window.addEventListener('scroll', function () {
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
  }, { passive: true });

  // Inner scrolls must not chain into the pinned document. (No smooth
  // scroll-behavior on the virtualized catalog: it animates the
  // virtualizer's own scrollTop corrections, which reads as the list
  // drifting on its own.)
  var webCss = document.createElement('style');
  webCss.textContent = '*{overscroll-behavior:contain;}';
  (document.head || document.documentElement).appendChild(webCss);

  // Site-style free scrolling: the app maps each wheel tick to one focus
  // step (remote-control design). Over a vertical scroller, cut the app's
  // handlers out and let the browser scroll it natively (momentum, several
  // rows per flick). Elsewhere (e.g. the live player) the app keeps the
  // wheel for channel zapping. While scrolling, hover events are muted:
  // items sliding under the cursor would steal focus, and the focus
  // scrollIntoView then fights the user's scroll. The flag below tells the
  // catalog to skip its TV row-snapping (it pulled short scrolls back).
  self.__xsolFreeScroll = true;
  // The scroll is driven here (not left to the browser default): Chrome
  // latches a wheel gesture to the element under the cursor, and the
  // virtualizer recycles tiles on the first scrolled frame, killing the
  // gesture — wheel over a poster then scrolled nothing.
  var wheelUntil = 0;
  window.addEventListener('wheel', function (e) {
    var el = e.target instanceof Element ? e.target : null;
    for (; el && el !== document.documentElement; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 1 &&
          /(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
        wheelUntil = Date.now() + 300;
        e.stopImmediatePropagation();
        e.preventDefault();
        el.scrollTop += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        return;
      }
    }
  }, { capture: true, passive: false });
  ['mouseover', 'mouseenter', 'mousemove'].forEach(function (type) {
    window.addEventListener(type, function (e) {
      if (Date.now() < wheelUntil) e.stopImmediatePropagation();
    }, true);
  });

  // No scaling of any kind, by the owner's call after trying letterbox and
  // stretch: the stage is the app's own fixed 1920x1080 layout, 1:1, and
  // fullscreen (double-click or F11) on a 1080p screen is the intended view.
  document.addEventListener('dblclick', function () {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  });
})();
