// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StorageService } from './storage-service';

/**
 * Favourites are written from several screens: the channel list, the player's
 * green key, and the list editor — one by one or several at once. Hanging the
 * panel sync on each caller missed three of them in 19/12/2026 (unfavouriting
 * on the TV never reached the phone), so it listens to the one funnel they all
 * go through: `setFavorites`. These tests pin that funnel.
 */
describe('StorageService.observeFavorites', () => {
  afterEach(() => {
    StorageService.observeFavorites(null);
    StorageService.setFavorites([]);
  });

  it('reports before and after when a favourite is added', () => {
    StorageService.setFavorites(['a']);
    const seen = vi.fn();
    StorageService.observeFavorites(seen);

    StorageService.setFavorites(['a', 'b']);

    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen.mock.calls[0][0]).toEqual(['a']);
    expect(seen.mock.calls[0][1]).toEqual(['a', 'b']);
  });

  it('reports a removal, which is what has to reach the other devices', () => {
    StorageService.setFavorites(['a', 'b']);
    const seen = vi.fn();
    StorageService.observeFavorites(seen);

    StorageService.setFavorites(['a']);

    const [before, after] = seen.mock.calls[0];
    expect(before).toEqual(['a', 'b']);
    expect(after).toEqual(['a']);
  });

  it('covers toggleFavorite, which the list and the green key use', () => {
    StorageService.setFavorites([]);
    const seen = vi.fn();
    StorageService.observeFavorites(seen);

    StorageService.toggleFavorite('ch1');
    StorageService.toggleFavorite('ch1');

    expect(seen).toHaveBeenCalledTimes(2);
    expect(seen.mock.calls[0][1]).toEqual(['ch1']);
    expect(seen.mock.calls[1][1]).toEqual([]);
  });

  it('covers removing several at once, as the list editor does', () => {
    StorageService.setFavorites(['a', 'b', 'c']);
    const seen = vi.fn();
    StorageService.observeFavorites(seen);

    // Same shape as ChannelListEditor.removeSelectedFavorites.
    const selected = new Set(['a', 'c']);
    StorageService.setFavorites(
      StorageService.getFavorites().filter(key => !selected.has(key)),
    );

    const [before, after] = seen.mock.calls[0];
    expect(before).toEqual(['a', 'b', 'c']);
    expect(after).toEqual(['b']);
  });

  it('an observer that throws never breaks saving the favourite', () => {
    StorageService.setFavorites([]);
    StorageService.observeFavorites(() => {
      throw new Error('sync down');
    });

    expect(() => StorageService.setFavorites(['a'])).not.toThrow();
    expect(StorageService.getFavorites()).toEqual(['a']);
  });

  it('stops reporting once the observer is cleared', () => {
    const seen = vi.fn();
    StorageService.observeFavorites(seen);
    StorageService.observeFavorites(null);

    StorageService.setFavorites(['a']);

    expect(seen).not.toHaveBeenCalled();
  });
});
