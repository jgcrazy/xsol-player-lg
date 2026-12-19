import { StorageService } from '../storage-service';
import { createLogger } from '../../utils/logger';
import { channelKey, favoriteSyncId } from '../../utils/channel';
import type { Channel, WatchlistEntry, WatchlistKind } from '../../types';
import { PanelClient } from './panel-client';

const log = createLogger('FavSync');

// The panel takes at most 100 items per call; it answers with the account's whole set.
const MAX_BATCH = 100;

type FavKind = 'live' | 'vod' | 'series';

interface ServerItem {
  item_type: FavKind;
  item_id: string;
  meta: { name?: unknown; poster?: unknown; logo?: unknown; num?: unknown } | null;
  removed: boolean;
  updated_at: number;
}

interface PendingItem {
  accountId: string;
  kind: FavKind;
  id: string;
  removed: boolean;
  meta?: Record<string, unknown>;
  savedAt: number;
}

let enabled = false;
// Changes since the last successful push, keyed `${kind}|${id}`; the last write wins.
let pending: Record<string, PendingItem> = {};
let inFlight: Promise<void> | null = null;
// Favourites saved before sync was on have been offered to the panel, per account.
let seeded: Record<string, true> = {};
// Channels the panel favourited that this TV had not loaded yet, kept until it can
// translate `stream_id` -> `channelKey`. Without this a favourite from the phone is
// silently dropped when it arrives before the channel list.
let unresolvedLive: Record<string, true> = {};

/** The TV stamps with its own clock; the panel decides "newer" by its own. */
function toServerSec(ms: number): number {
  return Math.floor(ms / 1000) + PanelClient.clockOffsetSec;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Channel favourites are stored locally under `channelKey` (a hash of the URL,
 * because plain M3U has no id) but travel under `favoriteSyncId`. Translating
 * needs the loaded channel list, which only the app has — it is injected here.
 */
let channelSource: () => Channel[] = () => [];

function applyLive(items: ServerItem[]): void {
  const channels = channelSource();
  const bySyncId: Record<string, Channel> = {};
  for (let i = 0; i < channels.length; i++) {
    bySyncId[favoriteSyncId(channels[i])] = channels[i];
  }

  const current = StorageService.getFavorites();
  const have: Record<string, true> = {};
  for (let i = 0; i < current.length; i++) have[current[i]] = true;

  let next = current.slice();
  let changed = false;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.item_type !== 'live') continue;
    const channel = bySyncId[String(item.item_id)];
    if (!channel) {
      // Not loaded yet: remember so the next list load can finish the job.
      if (!item.removed) unresolvedLive[String(item.item_id)] = true;
      continue;
    }
    delete unresolvedLive[String(item.item_id)];
    const key = channelKey(channel);
    if (item.removed) {
      if (have[key]) {
        next = next.filter(k => k !== key);
        changed = true;
      }
    } else if (!have[key]) {
      next.push(key);
      have[key] = true;
      changed = true;
    }
  }

  if (changed) StorageService.setFavorites(next);
}

function applyWatchlist(accountId: string, items: ServerItem[]): void {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.item_type !== 'vod' && item.item_type !== 'series') continue;
    const kind = item.item_type as WatchlistKind;
    const itemId = String(item.item_id);
    const have = StorageService.isWatchlisted(accountId, kind, itemId);

    if (item.removed) {
      if (have) StorageService.removeWatchlist(accountId, kind, itemId);
      continue;
    }
    if (have) continue; // already there; the panel carries no richer data
    const meta = item.meta;
    const name = text(meta?.name);
    if (!name) continue; // nothing to draw a tile from
    const entry: WatchlistEntry = {
      accountId,
      kind,
      itemId,
      name,
      poster: text(meta?.poster),
      rating: '',
      categoryId: '',
      addedAt: Date.now(),
    };
    // Safe as an add: `have` above proved it is not there, so the toggle only adds.
    StorageService.toggleWatchlist(entry);
  }
}

async function push(accountId: string): Promise<void> {
  const batch = pending;
  const keys: string[] = [];
  for (const key in batch) {
    if (!Object.prototype.hasOwnProperty.call(batch, key)) continue;
    if (batch[key].accountId === accountId) keys.push(key);
  }
  const sent = keys.slice(-MAX_BATCH);
  const response = await PanelClient.favorites(sent.map(key => {
    const item = batch[key];
    const out: Record<string, unknown> = {
      item_type: item.kind,
      item_id: item.id,
      removed: item.removed,
      updated_at: toServerSec(item.savedAt),
    };
    if (!item.removed && item.meta) out.meta = item.meta;
    return out;
  }));

  // 422 = the panel rejected the batch's shape; resending is pointless and one
  // poisoned item would jam this TV's sync forever. Matches the Flutter client.
  if (response.status === 422) {
    for (let i = 0; i < sent.length; i++) delete pending[sent[i]];
    return;
  }
  if (response.status !== 200) return; // the batch stays pending for the next pulse
  const data = response.data;
  if (data.sync !== true) {
    FavoritesSync.setEnabled(false);
    return;
  }
  // A change made while the request was out is newer than what went: keep it.
  for (let i = 0; i < sent.length; i++) if (pending[sent[i]] === batch[sent[i]]) delete pending[sent[i]];

  const list = Array.isArray(data.items) ? data.items as ServerItem[] : [];
  applyLive(list);
  applyWatchlist(accountId, list);
  log.debug('Synced', `sent=${sent.length}`, `received=${list.length}`);

  if (!seeded[accountId]) {
    seeded[accountId] = true;
    seedFromStorage(accountId, list);
  }
}

/**
 * Favourites saved on this TV before the panel took them: offered once, only the
 * ones the panel does not know yet, so a removal from another device is never undone.
 */
function seedFromStorage(accountId: string, known: ServerItem[]): void {
  const have: Record<string, true> = {};
  for (let i = 0; i < known.length; i++) have[`${known[i].item_type}|${known[i].item_id}`] = true;

  const channels = channelSource();
  const byKey: Record<string, Channel> = {};
  for (let i = 0; i < channels.length; i++) byKey[channelKey(channels[i])] = channels[i];

  const favs = StorageService.getFavorites();
  for (let i = 0; i < favs.length; i++) {
    const channel = byKey[favs[i]];
    if (!channel) continue; // cannot derive the shared identity without the channel
    const id = favoriteSyncId(channel);
    const key = `live|${id}`;
    if (have[key] || pending[key]) continue;
    pending[key] = {
      accountId, kind: 'live', id, removed: false, savedAt: Date.now(),
      meta: { name: channel.name || '', logo: channel.logo || '', num: channel.channelNumber === undefined ? '' : String(channel.channelNumber) },
    };
  }

  const list = ([] as WatchlistEntry[])
    .concat(StorageService.getWatchlist(accountId, 'vod'))
    .concat(StorageService.getWatchlist(accountId, 'series'));
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const key = `${entry.kind}|${entry.itemId}`;
    if (have[key] || pending[key]) continue;
    pending[key] = {
      accountId, kind: entry.kind as FavKind, id: entry.itemId, removed: false,
      savedAt: entry.addedAt || Date.now(),
      meta: { name: entry.name, poster: entry.poster },
    };
  }
}

function queue(item: PendingItem): void {
  const key = `${item.kind}|${item.id}`;
  delete pending[key];
  const keys = Object.keys(pending);
  if (keys.length >= MAX_BATCH) delete pending[keys[0]];
  pending[key] = item;
}

/**
 * Favourites (live channel, movie, series) shared across the customer's devices
 * through the panel. Sibling of WatchProgressSync: same cadence, same `sync` flag.
 *
 * The difference is removal: unfavouriting travels as `removed: true` and comes
 * back as a tombstone, otherwise a device that was offline would re-send the
 * favourite and resurrect what another device deleted.
 */
export const FavoritesSync = {
  setEnabled(value: boolean): void {
    enabled = value;
  },

  /** The app owns the channel list; the sync needs it to translate ids both ways. */
  useChannelSource(source: () => Channel[]): void {
    channelSource = source;
  },

  /**
   * Watches the single funnel every favourite write goes through, so the list
   * editor and the player's green key are covered without each caller
   * remembering to call in. `accountId` is read at the moment of the change.
   */
  observeStorage(activeAccountId: () => string): void {
    StorageService.observeFavorites((before, after) => {
      const accountId = activeAccountId();
      if (!accountId) return;

      const byKey: Record<string, Channel> = {};
      for (const channel of channelSource()) byKey[channelKey(channel)] = channel;

      const had: Record<string, true> = {};
      for (const key of before) had[key] = true;
      const has: Record<string, true> = {};
      for (const key of after) has[key] = true;

      const changed = before.filter(k => !has[k]).concat(after.filter(k => !had[k]));
      for (const key of changed) {
        const channel = byKey[key];
        // Sem o canal não há como derivar a identidade compartilhada; o seed
        // da próxima sincronia pega o que ficou de fora.
        if (!channel) continue;
        const removed = !has[key];
        queue({
          accountId,
          kind: 'live',
          id: favoriteSyncId(channel),
          removed,
          savedAt: Date.now(),
          meta: removed ? undefined : {
            name: channel.name || '',
            logo: channel.logo || '',
            num: channel.channelNumber === undefined ? '' : String(channel.channelNumber),
          },
        });
      }
    });
  },

  /** A movie or series the viewer just added to, or removed from, the watchlist. */
  trackWatchlist(
    accountId: string,
    kind: WatchlistKind,
    itemId: string,
    removed: boolean,
    meta?: { name?: string; poster?: string },
  ): void {
    if (!accountId || !itemId) return;
    queue({
      accountId,
      kind: kind as FavKind,
      id: itemId,
      removed,
      savedAt: Date.now(),
      meta: removed ? undefined : { name: meta?.name || '', poster: meta?.poster || '' },
    });
  },

  /** Call after the channel list changes: finishes favourites that arrived early. */
  resolvePending(): void {
    const ids = Object.keys(unresolvedLive);
    if (!ids.length) return;
    applyLive(ids.map(id => ({
      item_type: 'live' as FavKind, item_id: id, meta: null, removed: false, updated_at: 0,
    })));
  },

  /** Pushes what changed and merges the panel's set into this TV's favourites. */
  sync(accountId: string): Promise<void> {
    if (!enabled || !accountId) return Promise.resolve();
    if (inFlight) return inFlight;
    inFlight = push(accountId).then(
      () => { inFlight = null; },
      (error) => { inFlight = null; throw error; },
    );
    return inFlight;
  },
};
