// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PlaylistEntry } from '../types';
import { TabBar, SEARCH_INPUT_MAX_WIDTH } from './tab-bar';

let onSwitch: ReturnType<typeof vi.fn>;
let onBack: ReturnType<typeof vi.fn>;
let onEnter: ReturnType<typeof vi.fn>;
let onSearchQuery: ReturnType<typeof vi.fn>;
let onSearchLeave: ReturnType<typeof vi.fn>;
let onSearchClose: ReturnType<typeof vi.fn>;
let bar: TabBar;

beforeEach(() => {
  document.body.innerHTML = '';
  document.body.className = '';
  onSwitch = vi.fn();
  onBack = vi.fn();
  onEnter = vi.fn();
  onSearchQuery = vi.fn();
  onSearchLeave = vi.fn();
  onSearchClose = vi.fn();
  bar = new TabBar({ onSwitch, onEnter, onBack, onSearchQuery, onSearchLeave, onSearchClose });
  bar.setSections(true); // Xtream by default
  bar.setShown(true);
});

const items = () => Array.from(document.querySelectorAll('.tab-bar-item')).map((b) => b.textContent || b.getAttribute('aria-label'));
const focusedLabel = () => document.querySelector('.tab-bar-item.focused')?.textContent ?? null;

describe('TabBar', () => {
  it('renders the app title and the full section set for an Xtream account', () => {
    expect(bar.shown).toBe(true);
    expect(document.querySelector('.tab-bar-title')?.textContent).toBe('XSol Player');
    expect(items()).toEqual(['Home', 'TV', 'Movies', 'Series', 'Settings']);
    expect(focusedLabel()).toBe(null); // shown but not focused → no ring
    expect(document.body.classList.contains('tabbar-docked')).toBe(true);
  });

  it('shows the colour-key legend it is given, in the remote colours', () => {
    const legend = () => Array.from(document.querySelectorAll('.tab-bar-legend-item'))
      .map((el) => [el.querySelector('.tab-bar-legend-dot')?.className.split('--')[1], el.textContent?.trim()]);
    expect(legend()).toEqual([]);

    bar.setLegend([{ key: 'red', label: 'Guide' }, { key: 'blue', label: 'Settings' }]);
    expect(legend()).toEqual([['red', 'Guide'], ['blue', 'Settings']]);

    bar.setLegend([]);
    expect(legend()).toEqual([]);
  });

  it('renders only Home/TV/Settings for an M3U-only account', () => {
    bar.setSections(false);
    expect(items()).toEqual(['Home', 'TV', 'Settings']);
  });

  it('focus() puts the ring on the active tab', () => {
    bar.focus();
    expect(bar.focused).toBe(true);
    expect(focusedLabel()).toBe('TV');
  });

  it('blur() gives up focus so later input is no longer captured', () => {
    bar.focus();
    expect(bar.focused).toBe(true);
    bar.blur();
    expect(bar.focused).toBe(false);
    // A subsequent action is inert (handleAction returns early when not focused).
    bar.handleAction('select');
    expect(onEnter).not.toHaveBeenCalled();
  });

  it('right/left only move the focus ring; nothing switches until OK', () => {
    bar.focus();
    bar.handleAction('right');
    expect(focusedLabel()).toBe('Movies');
    bar.handleAction('right');
    expect(focusedLabel()).toBe('Series');
    bar.handleAction('left');
    bar.handleAction('left');
    bar.handleAction('left');
    expect(focusedLabel()).toBe('Home');
    expect(bar.focused).toBe(true);
    expect(onSwitch).not.toHaveBeenCalled();
    expect(onEnter).not.toHaveBeenCalled();
  });

  it('right from TV on an M3U account goes straight to Settings (no Movies/Series)', () => {
    bar.setSections(false);
    bar.focus();
    bar.handleAction('right');
    expect(focusedLabel()).toBe('Settings');
    bar.handleAction('select');
    expect(onSwitch).toHaveBeenLastCalledWith('settings');
  });

  it('lights the TV item for the guide and the Home item for the Access screen', () => {
    const activeLabel = () => document.querySelector('.tab-bar-item.active')?.textContent ?? null;
    bar.setActive('epg');
    expect(activeLabel()).toBe('TV');
    bar.focus();
    expect(focusedLabel()).toBe('TV');
    bar.blur();

    bar.setActive('access');
    expect(activeLabel()).toBe('Home');
    // Neither has an item of its own to offer.
    expect(items()).toEqual(['Home', 'TV', 'Movies', 'Series', 'Settings']);
  });

  it('shows a clock and keeps it current while docked', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 8, 15, 9, 5));
      bar.setShown(false);
      bar.setShown(true);
      expect(document.querySelector('.tab-bar-time')?.textContent).toBe('09:05');
      expect(document.querySelector('.tab-bar-date')?.textContent).toMatch(/15/);

      vi.setSystemTime(new Date(2026, 8, 15, 9, 6));
      vi.advanceTimersByTime(20 * 1000);
      expect(document.querySelector('.tab-bar-time')?.textContent).toBe('09:06');

      // Hidden (full-screen player): the timer stops with it.
      bar.setShown(false);
      vi.setSystemTime(new Date(2026, 8, 15, 9, 30));
      vi.advanceTimersByTime(60 * 1000);
      expect(document.querySelector('.tab-bar-time')?.textContent).toBe('09:06');
    } finally {
      vi.useRealTimers();
    }
  });

  it('OK switches to the focused section, enters it and drops focus', () => {
    bar.focus();
    bar.handleAction('right');
    bar.handleAction('select');
    expect(onSwitch).toHaveBeenCalledWith('movies');
    expect(onEnter).toHaveBeenCalledWith('movies');
    expect(bar.focused).toBe(false);
    expect(focusedLabel()).toBe(null);
  });

  it('OK on the current section enters it without switching', () => {
    bar.focus();
    bar.handleAction('select');
    expect(onSwitch).not.toHaveBeenCalled();
    expect(onEnter).toHaveBeenCalledWith('live');
  });

  it('down after moving the ring returns to the current section', () => {
    bar.focus();
    bar.handleAction('right');
    bar.handleAction('down');
    expect(onSwitch).not.toHaveBeenCalled();
    expect(onEnter).toHaveBeenCalledWith('live');
    bar.focus();
    expect(focusedLabel()).toBe('TV');
  });

  it('back drops focus and asks the host to leave for the start screen', () => {
    bar.focus();
    bar.handleAction('right');
    bar.handleAction('back');
    expect(onBack).toHaveBeenCalledOnce();
    expect(onEnter).not.toHaveBeenCalled();
    expect(onSwitch).not.toHaveBeenCalled();
    expect(bar.focused).toBe(false);
  });

  it('up is a no-op on the bar (topmost)', () => {
    bar.focus();
    bar.handleAction('up');
    expect(bar.focused).toBe(true);
    expect(focusedLabel()).toBe('TV');
    expect(onEnter).not.toHaveBeenCalled();
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it('ignores key input while not focused', () => {
    bar.handleAction('right');
    bar.handleAction('select');
    expect(onSwitch).not.toHaveBeenCalled();
    expect(onEnter).not.toHaveBeenCalled();
  });

  it('setShown(false) hides the bar, clears focus, and undocks', () => {
    bar.focus();
    bar.setShown(false);
    expect(bar.shown).toBe(false);
    expect(bar.focused).toBe(false);
    expect(document.body.classList.contains('tabbar-docked')).toBe(false);
    expect(document.querySelector('.tab-bar')?.classList.contains('tab-bar--hidden')).toBe(true);
  });

  it('clamps the active section to Live when switching to a set that lacks it', () => {
    bar.setActive('movies');
    bar.setSections(false); // M3U has no Movies
    bar.focus();
    expect(focusedLabel()).toBe('TV');
  });

  it('enters a tab on a pointer click by coordinate hit-test', () => {
    bar.init();
    const seriesBtn = document.querySelectorAll('.tab-bar-item')[3] as HTMLElement;
    seriesBtn.getBoundingClientRect = () =>
      ({ left: 200, top: 0, width: 100, height: 40, right: 300, bottom: 40, x: 200, y: 0, toJSON() {} }) as DOMRect;
    const origFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => seriesBtn;
    document.dispatchEvent(new MouseEvent('click', { clientX: 250, clientY: 20, bubbles: true }));
    document.elementFromPoint = origFromPoint;
    expect(onEnter).toHaveBeenCalledWith('series');
    expect(bar.focused).toBe(false);
  });

  it('the pointer moves the ring onto the item under it and drops it on leaving', () => {
    bar.init();
    const over = (el: Element) => el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    over(document.querySelectorAll('.tab-bar-item')[3].querySelector('.tab-bar-icon')!);
    expect(bar.focused).toBe(true);
    expect(focusedLabel()).toBe('Series');
    over(document.body);
    expect(bar.focused).toBe(false);
    expect(focusedLabel()).toBe(null);
  });

  it('gives up D-pad focus when the pointer picks something in the view', () => {
    bar.init();
    bar.focus();
    document.body.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    expect(bar.focused).toBe(false);
  });
});

it('leaves the search box off the bar', () => {
  expect(document.querySelector('.tab-bar-search')).toBeNull();
});

// Search is off the bar for now (inBar: false); kept to re-enable it.
describe.skip('TabBar inline search', () => {
  const input = () => document.querySelector<HTMLInputElement>('.tab-bar-search-input');
  const expanded = () => !!document.querySelector('.tab-bar-search.expanded');

  it('Select on the Search tab expands the inline box (without switching views yet)', () => {
    bar.setActive('search');
    bar.focus();
    bar.handleAction('select');
    expect(expanded()).toBe(true);
    expect(onEnter).toHaveBeenCalledWith('search');
    expect(bar.focused).toBe(true);
  });

  it('typing in the box reports the query', () => {
    bar.setActive('search');
    bar.focus();
    bar.handleAction('select');
    const box = input()!;
    box.value = 'abc';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    expect(onSearchQuery).toHaveBeenLastCalledWith('abc');
  });

  it('ArrowDown / Enter in the box hands off to the results and releases the bar', () => {
    bar.setActive('search');
    bar.focus();
    bar.handleAction('select');
    input()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(onSearchLeave).toHaveBeenCalled();
    expect(bar.focused).toBe(false);
  });

  it('Escape collapses the box and notifies close', () => {
    bar.setActive('search');
    bar.focus();
    bar.handleAction('select');
    const box = input()!;
    box.value = 'abc';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(expanded()).toBe(false);
    expect(onSearchClose).toHaveBeenCalled();
  });

  it('Back collapses the expanded box and notifies close, keeping the bar focused', () => {
    bar.setActive('search');
    bar.focus();
    bar.handleAction('select');
    expect(expanded()).toBe(true);
    bar.handleAction('back');
    expect(expanded()).toBe(false);
    expect(onSearchClose).toHaveBeenCalled();
    expect(bar.focused).toBe(true);
  });

  it('a second click on the magnifier collapses the box (toggle)', () => {
    bar.init();
    const icon = document.querySelector('.tab-bar-search .search-icon') as HTMLElement;
    icon.getBoundingClientRect = () =>
      ({ left: 1700, top: 0, width: 44, height: 44, right: 1744, bottom: 44, x: 1700, y: 0, toJSON() {} }) as DOMRect;
    const orig = document.elementFromPoint;
    document.elementFromPoint = () => icon;
    document.dispatchEvent(new MouseEvent('click', { clientX: 1720, clientY: 20, bubbles: true }));
    expect(expanded()).toBe(true);
    document.dispatchEvent(new MouseEvent('click', { clientX: 1720, clientY: 20, bubbles: true }));
    expect(expanded()).toBe(false);
    document.elementFromPoint = orig;
  });

  it('caps the expanded box width so it does not span the whole bar (M3U-only leaves a big gap)', () => {
    bar.setSections(false); // M3U-only: only Live / Guide / Settings / Search, so the gap is largest
    bar.setActive('search');
    bar.focus();
    bar.handleAction('select'); // expands
    const box = document.querySelector<HTMLInputElement>('.tab-bar-search-input')!;
    const icon = document.querySelector<HTMLElement>('.tab-bar-search .search-icon')!;
    const settings = document.querySelector<HTMLElement>('.tab-bar-item[data-section="settings"]')!;
    const rect = (left: number, right: number): DOMRect =>
      ({ left, right, top: 0, bottom: 44, width: right - left, height: 44, x: left, y: 0, toJSON() {} }) as DOMRect;
    icon.getBoundingClientRect = () => rect(1760, 1804);
    settings.getBoundingClientRect = () => rect(120, 240); // far left → a ~1500px gap the old code would fill
    (bar as unknown as { setSearchWidth(i: HTMLInputElement): void }).setSearchWidth(box);
    expect(parseInt(box.style.width, 10)).toBe(SEARCH_INPUT_MAX_WIDTH);
  });
});
