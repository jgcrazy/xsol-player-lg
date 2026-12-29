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

  // The stage is a fixed 1920x1080 TV layout; stretch it to fill the window
  // (owner's call: no letterbox bars, nothing clipped — a slight vertical
  // squeeze in a non-16:9 window is accepted). Fullscreen 1080p = exactly 1:1.
  function fitStage() {
    var b = document.body.style;
    b.transformOrigin = '0 0';
    b.transform = 'scale(' + (window.innerWidth / 1920) + ',' + (window.innerHeight / 1080) + ')';
  }
  window.addEventListener('resize', fitStage);
  if (document.body) fitStage();
  else document.addEventListener('DOMContentLoaded', fitStage);

  // Double-click toggles fullscreen.
  document.addEventListener('dblclick', function () {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  });
})();
