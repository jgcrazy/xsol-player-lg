// Browser-only shim, loaded before js/app.js. IPTV servers send no CORS headers
// and often serve plain http, so every cross-origin request is rerouted through
// this site's /proxy/ (see serve.mjs). The app itself is unchanged.
(function () {
  'use strict';

  function proxied(url) {
    var u;
    try { u = new URL(String(url), location.href); } catch (e) { return url; }
    if (u.origin === location.origin || (u.protocol !== 'http:' && u.protocol !== 'https:')) return url;
    return location.origin + '/proxy/' + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search;
  }

  var nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    if (input instanceof Request) {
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
})();
