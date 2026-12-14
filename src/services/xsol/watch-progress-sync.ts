import { StorageService } from '../storage-service';
import { createLogger } from '../../utils/logger';
import type { ResumeEntry, ResumeKind } from '../../types';
import { PanelClient } from './panel-client';

const log = createLogger('WatchSync');

// The panel takes at most 50 items per call; it answers with the account's whole set.
const MAX_BATCH = 50;

interface ServerItem {
  item_type: ResumeKind;
  item_id: string;
  series_id: string | null;
  season?: number | null;
  episode?: number | null;
  position_sec: number;
  duration_sec: number;
  meta: { name?: unknown; poster?: unknown; ext?: unknown; series_name?: unknown } | null;
  completed: boolean;
  updated_at: number;
}

let enabled = false;
// Positions saved since the last successful push, keyed `${kind}|${itemId}`; the last write wins.
let pending: Record<string, ResumeEntry> = {};
let inFlight: Promise<void> | null = null;
// Accounts whose positions saved before sync was on have been offered to the panel.
let seeded: Record<string, true> = {};

// Positions are stamped by this TV's clock; the panel decides "newer" by its own.
function toServerSec(ms: number): number {
  return Math.floor(ms / 1000) + PanelClient.clockOffsetSec;
}

function toLocalMs(sec: number): number {
  return (sec - PanelClient.clockOffsetSec) * 1000;
}

// The panel rejects the whole batch (422) unless these are integers in 0..65535.
function isPanelSmallInt(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 65535;
}

function toItem(entry: ResumeEntry): Record<string, unknown> {
  const item: Record<string, unknown> = {
    item_type: entry.kind,
    item_id: entry.itemId,
    position_sec: Math.round(entry.position),
    duration_sec: Math.max(1, Math.round(entry.duration)),
    // When it was watched, not when it arrived: a TV back from standby does not beat the phone.
    updated_at: toServerSec(entry.updatedAt),
    // What another TV needs to draw the tile and rebuild the stream URL; never the URL itself.
    meta: { name: entry.name, poster: entry.poster, ext: entry.ext },
  };
  if (entry.watchlistOwner) item.series_id = entry.watchlistOwner.itemId;
  if (entry.kind === 'episode') {
    // The account page reads these; name stays as is because other TVs draw the tile from it.
    if (isPanelSmallInt(entry.season)) item.season = entry.season;
    if (isPanelSmallInt(entry.episode)) item.episode = entry.episode;
    if (entry.seriesName) (item.meta as Record<string, unknown>).series_name = entry.seriesName;
  }
  return item;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function applyServerItem(accountId: string, item: ServerItem): void {
  const kind = item.item_type;
  const itemId = String(item.item_id);
  const local = StorageService.getResume(accountId, kind, itemId);
  const remoteAt = toLocalMs(Number(item.updated_at));
  if (local && local.updatedAt >= remoteAt) return;
  if (item.completed) {
    if (local) StorageService.clearResume(accountId, kind, itemId);
    return;
  }
  const meta = item.meta;
  if (!local && !meta) return; // nothing to draw a tile from
  const entry: ResumeEntry = {
    accountId, kind, itemId,
    name: text(meta?.name) || (local ? local.name : ''),
    poster: text(meta?.poster) || (local ? local.poster : ''),
    ext: text(meta?.ext) || (local ? local.ext : ''),
    position: Number(item.position_sec) || 0,
    duration: Number(item.duration_sec) || 0,
    updatedAt: remoteAt,
  };
  if (!entry.name) return;
  if (local?.episodeQueue) entry.episodeQueue = local.episodeQueue;
  if (kind === 'episode') {
    const seriesName = text(meta?.series_name) || local?.seriesName;
    if (seriesName) entry.seriesName = seriesName;
    const season = typeof item.season === 'number' ? item.season : local?.season;
    const episode = typeof item.episode === 'number' ? item.episode : local?.episode;
    if (season !== undefined) entry.season = season;
    if (episode !== undefined) entry.episode = episode;
  }
  if (local?.watchlistOwner) entry.watchlistOwner = local.watchlistOwner;
  else if (kind === 'episode' && item.series_id) entry.watchlistOwner = { kind: 'series', itemId: String(item.series_id) };
  StorageService.setResume(entry);
}

async function push(accountId: string): Promise<void> {
  const batch = pending;
  // Only what this call carries is forgotten on success; the seed can hold more than one batch.
  const keys: string[] = [];
  for (const key in batch) {
    if (!Object.prototype.hasOwnProperty.call(batch, key)) continue;
    // Positions on another source cannot be filed under this device's list on the panel.
    if (batch[key].accountId === accountId) keys.push(key);
  }
  const sent = keys.slice(-MAX_BATCH);
  const response = await PanelClient.watchProgress(sent.map(key => toItem(batch[key])));
  // 422 = the panel rejected the batch's shape; resending is pointless and one poisoned
  // item (e.g. an over-long item_id) would otherwise jam this TV's sync forever. Drop it,
  // matching the Flutter/Roku clients.
  if (response.status === 422) {
    for (let i = 0; i < sent.length; i++) delete pending[sent[i]];
    return;
  }
  if (response.status !== 200) return; // the batch stays pending for the next pulse
  const data = response.data;
  if (data.sync !== true) {
    WatchProgressSync.setEnabled(false);
    return;
  }
  // A position saved while the request was out is newer than what went: keep it.
  for (let i = 0; i < sent.length; i++) if (pending[sent[i]] === batch[sent[i]]) delete pending[sent[i]];
  const list = Array.isArray(data.items) ? data.items as ServerItem[] : [];
  for (let i = 0; i < list.length; i++) applyServerItem(accountId, list[i]);
  log.debug('Synced', `sent=${sent.length}`, `received=${list.length}`);
  if (!seeded[accountId]) {
    seeded[accountId] = true;
    seedFromStorage(accountId, list);
  }
}

// Positions saved on this TV before the panel took them: offered once, only the titles
// the panel does not know yet, so a newer position from another TV is never overwritten.
function seedFromStorage(accountId: string, known: ServerItem[]): void {
  const have: Record<string, true> = {};
  for (let i = 0; i < known.length; i++) have[`${known[i].item_type}|${known[i].item_id}`] = true;
  const local = StorageService.getResumeList(accountId);
  for (let i = 0; i < local.length; i++) {
    const key = `${local[i].kind}|${local[i].itemId}`;
    if (!have[key] && !pending[key]) pending[key] = local[i];
  }
}

/**
 * "Continue watching" shared across the customer's TVs through the panel
 * (PLANO-CONTA-CLIENTE §5.5). The panel only accepts it for a device linked to a
 * portal account with sync on; `sync` on every heartbeat says whether it does.
 */
export const WatchProgressSync = {
  setEnabled(value: boolean): void {
    enabled = value;
    // Unsent positions survive a sync-off (owner's call, 2026-12-01, matching the
    // Roku app): they upload on the next pulse after sync returns. Safe to keep -
    // the queue is capped at MAX_BATCH and push() only sends the active account's.
  },

  /** True once the panel's heartbeat confirmed this device syncs (account linked). */
  isEnabled(): boolean {
    return enabled;
  },

  /** A position the player just saved (or a title it just finished: position = duration). */
  track(entry: ResumeEntry): void {
    const key = `${entry.kind}|${entry.itemId}`;
    delete pending[key];
    const keys = Object.keys(pending);
    if (keys.length >= MAX_BATCH) delete pending[keys[0]];
    pending[key] = entry;
  },

  /** Pushes what changed and merges the panel's set into the stored positions of `accountId`. */
  sync(accountId: string): Promise<void> {
    if (!enabled || !accountId) return Promise.resolve();
    if (inFlight) return inFlight;
    inFlight = push(accountId).then(
      () => { inFlight = null; },
      (error) => { inFlight = null; throw error; },
    );
    return inFlight;
  },

  resetForTests(): void {
    enabled = false;
    pending = {};
    inFlight = null;
    seeded = {};
  },
};
