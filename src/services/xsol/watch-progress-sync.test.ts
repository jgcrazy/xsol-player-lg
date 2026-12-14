// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResumeEntry } from '../../types';
import { StorageService } from '../storage-service';
import { PanelClient } from './panel-client';
import { WatchProgressSync } from './watch-progress-sync';

const ACCOUNT = 'xsol-panel';

function entry(over: Partial<ResumeEntry>): ResumeEntry {
  return {
    accountId: ACCOUNT, kind: 'vod', itemId: '10', name: 'Filme exemplo', poster: 'p.jpg', ext: 'mkv',
    position: 600, duration: 3600, updatedAt: 5_000_000, ...over,
  };
}

function serverItem(over: Record<string, unknown>): Record<string, unknown> {
  return {
    item_type: 'vod', item_id: '10', series_id: null, position_sec: 900, duration_sec: 3600,
    meta: { name: 'Filme exemplo', poster: 'p.jpg', ext: 'mkv' }, completed: false, updated_at: 6_000, ...over,
  };
}

let post: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  WatchProgressSync.resetForTests();
  post = vi.fn(async () => ({ status: 200, data: { success: true, sync: true, items: [] } }));
  vi.spyOn(PanelClient, 'watchProgress').mockImplementation(post as never);
});

describe('WatchProgressSync', () => {
  it('sends nothing while the panel has not allowed it', async () => {
    WatchProgressSync.track(entry({}));
    await WatchProgressSync.sync(ACCOUNT);
    expect(post).not.toHaveBeenCalled();
  });

  it('sends only this list\'s positions, as the panel expects them, and forgets them once accepted', async () => {
    WatchProgressSync.setEnabled(true);
    WatchProgressSync.track(entry({ position: 100.4 }));
    WatchProgressSync.track(entry({ position: 600 })); // same title again: last write wins
    WatchProgressSync.track(entry({ kind: 'episode', itemId: '77', watchlistOwner: { kind: 'series', itemId: '5' } }));
    WatchProgressSync.track(entry({ accountId: 'other-list', itemId: '99' }));

    await WatchProgressSync.sync(ACCOUNT);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toEqual([
      { item_type: 'vod', item_id: '10', position_sec: 600, duration_sec: 3600, updated_at: 5_000, meta: { name: 'Filme exemplo', poster: 'p.jpg', ext: 'mkv' } },
      { item_type: 'episode', item_id: '77', series_id: '5', position_sec: 600, duration_sec: 3600, updated_at: 5_000, meta: { name: 'Filme exemplo', poster: 'p.jpg', ext: 'mkv' } },
    ]);

    await WatchProgressSync.sync(ACCOUNT);
    expect(post.mock.calls[1][0]).toEqual([]);
  });

  it('keeps the batch when the panel did not answer 200, and stops when it says sync is off', async () => {
    WatchProgressSync.setEnabled(true);
    WatchProgressSync.track(entry({}));
    post.mockResolvedValueOnce({ status: 500, data: {} });
    await WatchProgressSync.sync(ACCOUNT);
    await WatchProgressSync.sync(ACCOUNT);
    expect(post.mock.calls[1][0]).toHaveLength(1);

    post.mockResolvedValueOnce({ status: 200, data: { success: true, sync: false, items: [] } });
    await WatchProgressSync.sync(ACCOUNT);
    await WatchProgressSync.sync(ACCOUNT);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('drops a batch the panel rejects with 422 instead of jamming forever', async () => {
    WatchProgressSync.setEnabled(true);
    WatchProgressSync.track(entry({}));
    post.mockResolvedValueOnce({ status: 422, data: { message: 'invalid' } });
    await WatchProgressSync.sync(ACCOUNT);
    await WatchProgressSync.sync(ACCOUNT); // the poisoned item is gone: second push is empty
    expect(post.mock.calls[1][0]).toEqual([]);
  });

  it('keeps unsent positions across a sync-off and uploads them once sync returns', async () => {
    WatchProgressSync.setEnabled(true);
    WatchProgressSync.track(entry({}));
    WatchProgressSync.setEnabled(false); // the cloud switch, or the panel pausing sync
    await WatchProgressSync.sync(ACCOUNT);
    expect(post).not.toHaveBeenCalled();

    WatchProgressSync.setEnabled(true);
    await WatchProgressSync.sync(ACCOUNT);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toHaveLength(1);
    expect(post.mock.calls[0][0][0]).toMatchObject({ item_type: 'vod', item_id: '10' });
  });

  it('offers the positions saved before sync was on, once, and only the titles the panel lacks', async () => {
    WatchProgressSync.setEnabled(true);
    StorageService.setResume(entry({ itemId: '1', position: 600 }));
    StorageService.setResume(entry({ itemId: '2', position: 700 }));
    StorageService.setResume(entry({ accountId: 'other-list', itemId: '3' }));
    post.mockResolvedValueOnce({ status: 200, data: { success: true, sync: true, items: [serverItem({ item_id: '2', position_sec: 900 })] } });

    await WatchProgressSync.sync(ACCOUNT);
    await WatchProgressSync.sync(ACCOUNT);
    expect(post.mock.calls[1][0]).toEqual([
      { item_type: 'vod', item_id: '1', position_sec: 600, duration_sec: 3600, updated_at: 5_000, meta: { name: 'Filme exemplo', poster: 'p.jpg', ext: 'mkv' } },
    ]);

    await WatchProgressSync.sync(ACCOUNT);
    expect(post.mock.calls[2][0]).toEqual([]);
  });

  it('offers a seed bigger than one batch over several pulses, losing none', async () => {
    WatchProgressSync.setEnabled(true);
    for (let i = 0; i < 60; i++) StorageService.setResume(entry({ itemId: String(i) }));

    await WatchProgressSync.sync(ACCOUNT); // first pulse: empty push, then the seed is filed
    await WatchProgressSync.sync(ACCOUNT);
    await WatchProgressSync.sync(ACCOUNT);
    expect(post.mock.calls.map(call => (call[0] as unknown[]).length)).toEqual([0, 50, 10]);
  });

  it('sends the series name, season and episode of an episode, and none of them for a movie', async () => {
    WatchProgressSync.setEnabled(true);
    WatchProgressSync.track(entry({ seriesName: 'Alpha', season: 2, episode: 5 }));
    WatchProgressSync.track(entry({
      kind: 'episode', itemId: '77', watchlistOwner: { kind: 'series', itemId: '5' },
      seriesName: 'Alpha', season: 2, episode: 5,
    }));

    await WatchProgressSync.sync(ACCOUNT);
    const [movie, episode] = post.mock.calls[0][0] as Record<string, unknown>[];
    expect(movie).not.toHaveProperty('season');
    expect(movie).not.toHaveProperty('episode');
    expect(movie.meta).toEqual({ name: 'Filme exemplo', poster: 'p.jpg', ext: 'mkv' });
    expect(episode).toMatchObject({
      season: 2, episode: 5,
      meta: { name: 'Filme exemplo', poster: 'p.jpg', ext: 'mkv', series_name: 'Alpha' },
    });
  });

  it('leaves out a season or episode the panel would reject, so the batch is not dropped', async () => {
    WatchProgressSync.setEnabled(true);
    WatchProgressSync.track(entry({ kind: 'episode', itemId: '77', season: 1.5, episode: -1 }));
    WatchProgressSync.track(entry({ kind: 'episode', itemId: '78', season: 70000, episode: 3 }));

    await WatchProgressSync.sync(ACCOUNT);
    const [a, b] = post.mock.calls[0][0] as Record<string, unknown>[];
    expect(a).not.toHaveProperty('season');
    expect(a).not.toHaveProperty('episode');
    expect(b).not.toHaveProperty('season');
    expect(b).toMatchObject({ episode: 3 });
  });

  it('keeps the series name, season and episode the panel sends, and the local ones when it omits them', async () => {
    WatchProgressSync.setEnabled(true);
    StorageService.setResume(entry({
      kind: 'episode', itemId: '8', position: 600, updatedAt: 1_000_000, seriesName: 'Bravo', season: 1, episode: 2,
    }));
    post.mockResolvedValueOnce({
      status: 200,
      data: {
        success: true, sync: true,
        items: [
          serverItem({
            item_id: '4', item_type: 'episode', series_id: '5', season: 3, episode: 7,
            meta: { name: 'S03E07 - Ep', poster: 'p.jpg', ext: 'mkv', series_name: 'Alpha' },
          }),
          serverItem({ item_id: '8', item_type: 'episode', series_id: '6' }),
        ],
      },
    });

    await WatchProgressSync.sync(ACCOUNT);

    expect(StorageService.getResume(ACCOUNT, 'episode', '4')).toMatchObject({ seriesName: 'Alpha', season: 3, episode: 7 });
    expect(StorageService.getResume(ACCOUNT, 'episode', '8')).toMatchObject({ seriesName: 'Bravo', season: 1, episode: 2 });
  });

  it('merges the panel\'s set: newer wins, completed clears, and local extras survive', async () => {
    WatchProgressSync.setEnabled(true);
    StorageService.setResume(entry({ itemId: '1', position: 600, updatedAt: 7_000_000 }));
    StorageService.setResume(entry({ itemId: '2', position: 600, updatedAt: 1_000_000, episodeQueue: [] }));
    StorageService.setResume(entry({ itemId: '3', position: 600, updatedAt: 1_000_000 }));
    post.mockResolvedValueOnce({
      status: 200,
      data: {
        success: true, sync: true,
        items: [
          serverItem({ item_id: '1', position_sec: 900 }),                    // older than local: ignored
          serverItem({ item_id: '2', position_sec: 900 }),                    // newer: position moves, queue kept
          serverItem({ item_id: '3', position_sec: 3500, completed: true }),  // finished elsewhere
          serverItem({ item_id: '4', item_type: 'episode', series_id: '5', position_sec: 300 }), // new here
          serverItem({ item_id: '6', meta: null }),                           // nothing to draw a tile from
        ],
      },
    });

    await WatchProgressSync.sync(ACCOUNT);

    expect(StorageService.getResume(ACCOUNT, 'vod', '1')!.position).toBe(600);
    expect(StorageService.getResume(ACCOUNT, 'vod', '2')).toMatchObject({ position: 900, updatedAt: 6_000_000, episodeQueue: [] });
    expect(StorageService.getResume(ACCOUNT, 'vod', '3')).toBeNull();
    expect(StorageService.getResume(ACCOUNT, 'episode', '4')).toMatchObject({
      name: 'Filme exemplo', ext: 'mkv', position: 300, duration: 3600, watchlistOwner: { kind: 'series', itemId: '5' },
    });
    expect(StorageService.getResume(ACCOUNT, 'vod', '6')).toBeNull();
  });
});
