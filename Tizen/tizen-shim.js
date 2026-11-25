// Samsung Tizen shim, loaded before js/app.js. The app keeps speaking webOS:
// this registers the remote's keys, renames their codes to the ones the app
// already maps, and routes exit and the screensaver to the Tizen APIs.
(function () {
  'use strict';
  if (!window.tizen) return;

  // The TV delivers only arrows / OK / Return until a key is registered.
  var REGISTERED = [
    'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue',
    'ChannelUp', 'ChannelDown',
    'MediaPlay', 'MediaPause', 'MediaStop', 'MediaRewind', 'MediaFastForward', 'MediaPlayPause',
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  ];
  REGISTERED.forEach(function (name) {
    try { tizen.tvinputdevice.registerKey(name); } catch (e) { /* key absent on this model */ }
  });

  // Tizen code -> the code CONFIG.KEYS expects (src/config.ts).
  var REMAP = { 10009: 461, 427: 33, 428: 34 };
  var PLAY_PAUSE = 10252;

  window.addEventListener('keydown', function (e) {
    var code = REMAP[e.keyCode];
    if (e.keyCode === PLAY_PAUSE) {
      var video = document.querySelector('video');
      code = video && !video.paused ? 19 : 415;
    }
    if (!code) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    var copy = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(copy, 'keyCode', { value: code });
    Object.defineProperty(copy, 'which', { value: code });
    e.target.dispatchEvent(copy);
  }, true);

  // window.close() does nothing in a Tizen web app.
  window.close = function () {
    try { tizen.application.getCurrentApplication().exit(); } catch (e) { /* already exiting */ }
  };

  // Samsung's own network listener, raised as the standard events the app
  // watches (src/services/network-status.ts).
  try {
    var network = window.webapis && webapis.network;
    if (network) {
      network.addNetworkStateChangeListener(function (state) {
        if (state === network.NetworkState.GATEWAY_DISCONNECTED) window.dispatchEvent(new Event('offline'));
        else if (state === network.NetworkState.GATEWAY_CONNECTED) window.dispatchEvent(new Event('online'));
      });
    }
  } catch (e) { /* not available on the emulator */ }

  // Samsung requires the screensaver off while video plays (media events do not
  // bubble, hence capture).
  function screenSaver(on) {
    try {
      var common = window.webapis && webapis.appcommon;
      if (common) common.setScreenSaver(common.AppCommonScreenSaverState[on ? 'SCREEN_SAVER_ON' : 'SCREEN_SAVER_OFF']);
    } catch (e) { /* not available on the emulator */ }
  }
  document.addEventListener('playing', function () { screenSaver(false); }, true);
  ['pause', 'ended', 'emptied'].forEach(function (type) {
    document.addEventListener(type, function () { screenSaver(true); }, true);
  });
})();
