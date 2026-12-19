import { describe, it, expect } from 'vitest';
import type { Channel } from '../types';
import {
  channelKey,
  favoriteSyncId,
  legacyChannelKey,
  xtreamStreamIdFromUrl,
} from './channel';

const ch = (url: string): Channel => ({
  id: '', name: '', logo: '', group: '', url, extras: null,
  playlistIds: [], catchup: '', catchupSource: '', catchupDays: 0,
});

describe('channelKey', () => {
  it('is deterministic for the same URL', () => {
    expect(channelKey(ch('http://host/a'))).toBe(channelKey(ch('http://host/a')));
  });

  it('ignores rotating authentication parameters', () => {
    const a = channelKey(ch('http://host/a?token=AAA&e=1'));
    const b = channelKey(ch('http://host/a?token=BBB&e=2'));
    expect(a).toBe(b);
  });

  it('keeps query channel identity while ignoring provider credentials', () => {
    expect(channelKey(ch('http://host/a?stid=1&mac=A&key=A')))
      .toBe(channelKey(ch('http://host/a?stid=1&mac=B&key=B')));
    expect(channelKey(ch('http://host/a?stid=1&mac=A&key=A')))
      .not.toBe(channelKey(ch('http://host/a?stid=2&mac=A&key=A')));
  });

  it('distinguishes streams whose identity is in the query string', () => {
    expect(channelKey(ch('http://host/a?id=1')))
      .not.toBe(channelKey(ch('http://host/a?id=2')));
  });

  it('ignores the fragment', () => {
    expect(channelKey(ch('http://host/a#frag'))).toBe(channelKey(ch('http://host/a')));
  });

  it('distinguishes different stream paths (e.g. HD vs SD variants)', () => {
    expect(channelKey(ch('http://host/hd'))).not.toBe(channelKey(ch('http://host/sd')));
  });

  it('returns a fixed-length 8-char hex string', () => {
    expect(channelKey(ch('http://host/a'))).toMatch(/^[0-9a-f]{8}$/);
  });

  it('handles an empty URL without throwing', () => {
    expect(channelKey(ch(''))).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe('legacyChannelKey', () => {
  it('reproduces query-stripped persisted keys for migration', () => {
    expect(legacyChannelKey(ch('http://host/a?id=1')))
      .toBe(legacyChannelKey(ch('http://host/a?id=2')));
  });
});

/**
 * Identity a favourite travels under. It has to match the Flutter and Roku apps
 * byte for byte, or one channel becomes two favourites that never meet.
 * Mirrored by `favoriteSyncId` in lib/services/favorites_sync.dart.
 */
describe('favoriteSyncId', () => {
  it('uses the Xtream stream id, not the URL hash', () => {
    expect(favoriteSyncId(ch('http://host:8080/u/p/12345.ts'))).toBe('12345');
    expect(favoriteSyncId(ch('http://host:8080/live/u/p/777.m3u8'))).toBe('777');
  });

  it('differs from channelKey on Xtream, so the other apps can read it', () => {
    const channel = ch('http://host:8080/u/p/12345.ts');
    expect(favoriteSyncId(channel)).not.toBe(channelKey(channel));
  });

  it('falls back to the URL hash for plain M3U', () => {
    const channel = ch('http://host/a/stream.m3u8');
    expect(favoriteSyncId(channel)).toBe(channelKey(channel));
    expect(favoriteSyncId(channel)).toHaveLength(8);
  });

  it('ignores a volatile token, so the id survives a list reload', () => {
    expect(favoriteSyncId(ch('http://host/a/stream.m3u8?token=aaa')))
      .toBe(favoriteSyncId(ch('http://host/a/stream.m3u8?token=bbb')));
  });

  it('keeps hashes apart for different streams', () => {
    expect(favoriteSyncId(ch('http://host/a.m3u8')))
      .not.toBe(favoriteSyncId(ch('http://host/b.m3u8')));
  });

  // The canonical FNV-1a 32-bit vectors; the Dart port asserts the same three.
  it('matches the hash vectors pinned in the Flutter port', () => {
    expect(channelKey(ch(''))).toBe('811c9dc5');
    expect(channelKey(ch('a'))).toBe('e40c292c');
    expect(channelKey(ch('foobar'))).toBe('bf9cf968');
  });
});

describe('xtreamStreamIdFromUrl', () => {
  it('reads the id with or without an extension', () => {
    expect(xtreamStreamIdFromUrl('http://host/u/p/42.ts')).toBe('42');
    expect(xtreamStreamIdFromUrl('http://host/u/p/42')).toBe('42');
  });

  it('is null when the last segment is not numeric', () => {
    expect(xtreamStreamIdFromUrl('http://host/a/stream.m3u8')).toBeNull();
    expect(xtreamStreamIdFromUrl('http://host/')).toBeNull();
    expect(xtreamStreamIdFromUrl('')).toBeNull();
  });

  it('is not fooled by a numeric query value', () => {
    expect(xtreamStreamIdFromUrl('http://host/a/stream.m3u8?id=99')).toBeNull();
  });
});
