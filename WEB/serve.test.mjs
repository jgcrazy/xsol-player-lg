import { test } from 'node:test';
import assert from 'node:assert/strict';
import { absolutizeHls, isBlockedHost, upstreamUrl } from './serve.mjs';

test('upstreamUrl maps proxy paths back to the original URL', () => {
  assert.equal(upstreamUrl('/proxy/http/host:8080/a/b.m3u8?t=1'), 'http://host:8080/a/b.m3u8?t=1');
  assert.equal(upstreamUrl('/proxy/https/host'), 'https://host/');
  assert.equal(upstreamUrl('/proxy/ftp/host/a'), null);
  assert.equal(upstreamUrl('/index.html'), null);
});

test('absolutizeHls resolves segment lines and URI attributes', () => {
  const text = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6,\nseg1.ts\n/root/seg2.ts\nhttp://other/seg3.ts';
  assert.equal(absolutizeHls(text, 'http://host/live/ch1/index.m3u8'),
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://host/live/ch1/key.bin"\n#EXTINF:6,\n'
    + 'http://host/live/ch1/seg1.ts\nhttp://host/root/seg2.ts\nhttp://other/seg3.ts');
});

test('isBlockedHost rejects loopback and private targets', () => {
  for (const h of ['localhost', '127.0.0.1:80', '10.0.0.5', '192.168.1.2', '172.20.0.1', '[::1]', 'tv.local']) {
    assert.equal(isBlockedHost(h), true, h);
  }
  for (const h of ['host', 'host:8080', '8.8.8.8', '172.32.0.1']) assert.equal(isBlockedHost(h), false, h);
});
