import type { Channel } from '../types';
import { UNCATEGORIZED_GROUP } from '../types';
import { t } from '../i18n';

// Only the synthetic ungrouped bucket is localized — provider names are data.
export function groupDisplayLabel(group: string): string {
  return group === UNCATEGORIZED_GROUP ? t('channel.uncategorized') : group;
}

// FNV-1a (32-bit) — fast, dependency-free, non-cryptographic. Good enough for a
// stable short identity key; collisions are negligible at playlist scale.
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const VOLATILE_QUERY_PARAMS = new Set([
  'access_token',
  'auth',
  'auth_token',
  'e',
  'exp',
  'expires',
  'expiry',
  'hdnea',
  'hdnts',
  'key',
  'mac',
  'signature',
  'sig',
  'token',
  'wmsauthsign',
]);

function queryParamName(part: string): string {
  const raw = part.split('=', 1)[0].replace(/\+/g, ' ');
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

export function stableStreamUrl(url: string): string {
  const withoutFragment = url.split('#')[0];
  const queryAt = withoutFragment.indexOf('?');
  if (queryAt < 0) return withoutFragment;
  const base = withoutFragment.slice(0, queryAt);
  const query = withoutFragment.slice(queryAt + 1)
    .split('&')
    .filter(part => part && !VOLATILE_QUERY_PARAMS.has(queryParamName(part)))
    .sort()
    .join('&');
  return query ? `${base}?${query}` : base;
}

// TODO(cleanup, post-1.9.0): remove after the released query-stripped keys no
// longer need migration or compatibility lookup.
export function legacyChannelKey(ch: Channel): string {
  return fnv1a((ch.url || '').split('#')[0].split('?')[0]);
}

/** Stable per-stream identity used by all channel-scoped data. */
export function channelKey(ch: Channel): string {
  return fnv1a(stableStreamUrl(ch.url || ''));
}

/** `.../user/pass/12345.ts` -> `12345`. Null when the URL is not Xtream-shaped. */
export function xtreamStreamIdFromUrl(url: string): string | null {
  const path = stableStreamUrl(url).split('?')[0];
  const parts = path.split('/').filter(Boolean);
  const last = parts.length ? parts[parts.length - 1] : '';
  if (!last) return null;
  const dot = last.lastIndexOf('.');
  const id = dot > 0 ? last.slice(0, dot) : last;
  return /^\d+$/.test(id) ? id : null;
}

/**
 * Identity a favourite travels under, shared by all three apps: the Xtream
 * `stream_id` when the URL has one, and only for plain M3U the hash of the
 * normalised URL. This is NOT `channelKey`: that one is always the hash, which
 * the Flutter and Roku apps (which index by `stream_id`) cannot interpret.
 * Mirrored by `favoriteSyncId` in the Flutter app and `FavoriteSyncId` on Roku.
 */
export function favoriteSyncId(ch: Channel): string {
  const url = ch.url || '';
  return xtreamStreamIdFromUrl(url) ?? fnv1a(stableStreamUrl(url));
}
