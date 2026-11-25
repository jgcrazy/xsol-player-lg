import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { JSDOM } from 'jsdom';

function load() {
  const registered = [];
  let exited = false;
  const dom = new JSDOM('<body><video></video></body>', { runScripts: 'outside-only' });
  dom.window.tizen = {
    tvinputdevice: { registerKey: (name) => registered.push(name) },
    application: { getCurrentApplication: () => ({ exit: () => { exited = true; } }) },
  };
  dom.window.eval(readFileSync(new URL('./tizen-shim.js', import.meta.url), 'utf8'));
  const seen = [];
  dom.window.document.addEventListener('keydown', (e) => seen.push(e.keyCode));
  const press = (keyCode) => {
    const event = new dom.window.KeyboardEvent('keydown', { bubbles: true, keyCode });
    dom.window.document.body.dispatchEvent(event);
  };
  return { dom, registered, seen, press, exited: () => exited };
}

test('registers the colour, channel, media and number keys', () => {
  const { registered } = load();
  for (const name of ['ColorF0Red', 'ChannelUp', 'MediaPlayPause', '0', '9']) {
    assert.ok(registered.includes(name), name);
  }
});

test('renames Tizen key codes to the ones the app maps', () => {
  const { seen, press } = load();
  press(10009); // Return
  press(427);   // ChannelUp
  press(428);   // ChannelDown
  press(13);    // OK passes through untouched
  assert.deepEqual(seen, [461, 33, 34, 13]);
});

test('the single play/pause key follows the video state', () => {
  const { dom, seen, press } = load();
  const video = dom.window.document.querySelector('video');
  Object.defineProperty(video, 'paused', { value: true, configurable: true });
  press(10252);
  Object.defineProperty(video, 'paused', { value: false, configurable: true });
  press(10252);
  assert.deepEqual(seen, [415, 19]);
});

test('window.close exits the Tizen application', () => {
  const { dom, exited } = load();
  dom.window.close();
  assert.equal(exited(), true);
});
