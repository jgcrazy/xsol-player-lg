import type { Action } from '../types';
import { CONFIG } from '../config';
import { SpatialNav } from '../navigation/spatial-nav';
import { StorageService } from '../services/storage-service';
import { ActivationService } from '../services/xsol/activation-service';
import { WatchProgressSync } from '../services/xsol/watch-progress-sync';
import { isLunaAvailable, lunaRequest, type LunaResponse } from '../services/luna';
import { html, raw, type Safe } from '../utils/dom';
import { morph } from '../utils/morph';
import { isSourceEnabled } from '../utils/playlist';
import { getLocale, localeOptions, t, tp, type TextMessageKey } from '../i18n';
import { ConfirmationPrompt } from './confirmation-prompt';
import type { SettingsCategory } from './settings';
import {
  APPEARANCE_ICON, BELL_ICON, CAPTIONS_ICON, CHECK_ICON, CHEVRON_LEFT_ICON, CLOCK_ICON, CLOUD_ICON, DATABASE_ICON,
  EYE_OFF_ICON, GLOBE_ICON, GUIDE_ICON, INFO_ICON, LOCK_ICON, PLAYBACK_ICON, REFRESH_ICON, SOURCES_ICON, TRASH_ICON,
} from './icons';

/** The option screens a card can open, one per category. */
export type PreferencePane = SettingsCategory;

export interface PreferencesHandlers {
  onBack: () => void;
  /** Up from the top row: hand focus to the tab bar. Returns false when there is none. */
  onRevealTabBar: () => boolean;
  onOpenPane: (pane: PreferencePane) => void;
  onOpenReminders: () => void;
  /** The language changed: everything already on screen has to be redrawn. */
  onLocaleChanged: () => void;
  parentalEnabled: () => boolean;
  /** Asks for the PIN (new, or the current one) and flips parental control. */
  onToggleParental: () => void;
  /** The clock style changed: every time on screen has to be redrawn. */
  onTimeFormatChanged: () => void;
  /** The automatic refresh was switched: timers have to be rescheduled. */
  onRefreshChanged: () => void;
  /** A history was cleared: the lists built from it are stale. */
  onHistoryCleared: () => void;
  reminderCount: () => number;
  /** Every channel group, hidden ones included. */
  liveCategories: () => CategoryRow[];
  toggleLiveCategory: (key: string) => void;
  /** The catalog's categories by name, or null when this access has no catalog. */
  catalogCategories: (kind: 'vod' | 'series') => Promise<string[] | null>;
  /** The hidden set changed: lists built from the categories are stale. */
  onCategoriesChanged: (kind: CategoryKind) => void;
}

export type CategoryKind = 'live' | 'vod' | 'series';
export interface CategoryRow { key: string; label: string; hidden: boolean }

interface Picker {
  kind: CategoryKind;
  title: TextMessageKey;
  rows: CategoryRow[];
  loading: boolean;
  /** The card to put focus back on. */
  cardId: string;
}

interface Card {
  id: string;
  icon: string;
  title: TextMessageKey;
  subtitle: () => string;
  /** What this option is, in the words the detail pane shows the customer. */
  desc: TextMessageKey;
  /** What the OK key does here; 'none' = informational only. */
  ok: 'change' | 'open' | 'clear' | 'none';
  /** null = no switch; otherwise its state. */
  on?: () => boolean;
  /** Greyed out, not selectable. */
  soon?: boolean;
  run: () => void;
}

interface Group {
  title: TextMessageKey;
  cards: Card[];
}

// One card per menu row: the left column is a single vertical list.
const CARDS_PER_ROW = 1;

const OK_HINTS: Record<Exclude<Card['ok'], 'none'>, TextMessageKey> = {
  change: 'prefs.ok.change',
  open: 'prefs.ok.open',
  clear: 'prefs.ok.clear',
};

function formatKey(key: string): string {
  return key.length === 6 ? `${key.slice(0, 3)} ${key.slice(3)}` : key;
}

// The panel sends either "YYYY-MM-DD HH:MM:SS" or an ISO timestamp.
function panelDate(value: string): Date | null {
  if (!value) return null;
  const parsed = new Date(value.indexOf('T') === -1 ? value.replace(' ', 'T') : value);
  return isNaN(parsed.getTime()) ? null : parsed;
}

function shortDate(date: Date): string {
  try {
    return date.toLocaleDateString(getLocale(), { day: '2-digit', month: '2-digit', year: 'numeric' });
  } catch {
    return date.toLocaleDateString();
  }
}

interface SystemInfoResponse extends LunaResponse {
  modelName?: string;
  sdkVersion?: string;
  firmwareVersion?: string;
}

/**
 * The Settings landing screen: cards in groups, each showing its current value.
 * A card flips a switch, runs an action behind a confirmation, or opens the
 * pane that holds the detailed options.
 */
export class Preferences {
  private nav: SpatialNav;
  private prompt = new ConfirmationPrompt();
  private opened = false;
  private picker: Picker | null = null;
  private changedKinds: Partial<Record<CategoryKind, true>> = {};
  /** The card the right-hand pane describes; follows the menu focus. */
  private detailId = 'device-info';
  private sysInfo: { model: string; system: string } | null = null;
  private sysInfoRequested = false;

  constructor(
    private container: HTMLElement,
    private handlers: PreferencesHandlers,
  ) {
    this.nav = new SpatialNav(container, (el) => this.onMenuFocus(el));
    this.container.setAttribute('data-self-activate', '');
    this.container.addEventListener('click', (event: MouseEvent) => {
      if (this.prompt.visible) return;
      const control = (event.target as HTMLElement).closest<HTMLElement>('[data-focusable]');
      if (!control) return;
      this.nav.focus(control);
      this.activate(control);
    });
  }

  open(): void {
    this.opened = true;
    this.fetchSystemInfo();
    this.render();
    // Coming back from a pane a card opened, focus returns to that card;
    // otherwise (or on the first visit) it starts at the top.
    const last = this.container.querySelector<HTMLElement>(
      `[data-key="card:${this.detailId}"][data-focusable]`);
    const first = this.container.querySelector<HTMLElement>('.prefs-card[data-focusable]');
    const target = last ?? first;
    if (target) this.nav.focus(target);
    if (target === first) {
      // Focusing the first card scrolls it into view; the title above it belongs on screen too.
      const scroll = this.container.querySelector<HTMLElement>('.prefs-scroll');
      if (scroll) {
        scroll.scrollTop = 0;
        requestAnimationFrame(() => { scroll.scrollTop = 0; });
      }
    }
  }

  close(): void {
    this.opened = false;
    this.prompt.hide();
    this.flushCategoryChanges();
    this.picker = null;
  }

  /** Redraws the values after something outside this screen changed them. */
  refresh(): void {
    if (this.opened) this.render();
  }

  handleAction(action: Action): void {
    if (this.prompt.visible) {
      this.prompt.handleAction(action);
      return;
    }
    if (action === 'back') {
      if (this.picker) this.closePicker();
      else this.handlers.onBack();
      return;
    }
    if (action === 'select') {
      if (this.nav.focused) this.activate(this.nav.focused);
      return;
    }
    if (action !== 'up' && action !== 'down' && action !== 'left' && action !== 'right') return;
    this.move(action);
  }

  // The cards sit in rows of three inside their groups, so the D-pad follows
  // that grid by position instead of guessing from geometry: Down from a short
  // row lands on the nearest card of the next one, and nothing is skipped.
  private move(direction: 'up' | 'down' | 'left' | 'right'): void {
    const focused = this.nav.focused;
    const onBack = focused?.dataset.prefsAction === 'back';
    const rows = this.picker
      ? this.picker.rows.map((row) => [`row:${row.key}`])
      : this.cardRows();
    if (!rows.length) {
      if (direction === 'up' && onBack) this.handlers.onRevealTabBar();
      else this.focusKey('prefs-back');
      return;
    }
    if (onBack || !focused) {
      if (direction === 'up') this.handlers.onRevealTabBar();
      else if (direction === 'down' || direction === 'right') this.focusKey(rows[0][0]);
      return;
    }
    const key = focused.dataset.key ?? '';
    let row = -1;
    let column = 0;
    for (let r = 0; r < rows.length; r++) {
      const c = rows[r].indexOf(key);
      if (c !== -1) { row = r; column = c; }
    }
    if (row === -1) { this.focusKey(rows[0][0]); return; }
    if (direction === 'left') {
      if (column > 0) this.focusKey(rows[row][column - 1]);
    } else if (direction === 'right') {
      if (column < rows[row].length - 1) this.focusKey(rows[row][column + 1]);
    } else if (direction === 'down') {
      if (row < rows.length - 1) this.focusKey(rows[row + 1][Math.min(column, rows[row + 1].length - 1)]);
    } else if (row > 0) {
      this.focusKey(rows[row - 1][Math.min(column, rows[row - 1].length - 1)]);
    } else {
      this.focusKey('prefs-back');
    }
  }

  private cardRows(): string[][] {
    const rows: string[][] = [];
    this.groups().forEach((group) => {
      for (let i = 0; i < group.cards.length; i += CARDS_PER_ROW) {
        rows.push(group.cards.slice(i, i + CARDS_PER_ROW).map((card) => `card:${card.id}`));
      }
    });
    return rows;
  }

  private focusKey(key: string): void {
    const el = this.container.querySelector<HTMLElement>(`[data-key="${key}"][data-focusable]`);
    if (!el) return;
    this.nav.focus(el);
    // The title belongs on screen with the first row and with the back button.
    const firstRow = this.picker ? this.picker.rows.slice(0, 1).map((row) => `row:${row.key}`) : (this.cardRows()[0] ?? []);
    if (key === 'prefs-back' || firstRow.indexOf(key) !== -1) {
      const scroll = this.container.querySelector<HTMLElement>('.prefs-scroll');
      if (scroll) {
        scroll.scrollTop = 0;
        requestAnimationFrame(() => { scroll.scrollTop = 0; });
      }
    }
  }

  private activate(control: HTMLElement): void {
    if (control.dataset.prefsAction === 'back') {
      if (this.picker) this.closePicker();
      else this.handlers.onBack();
      return;
    }
    if (control.dataset.rowKey !== undefined) {
      this.toggleRow(control.dataset.rowKey);
      return;
    }
    const id = control.dataset.cardId;
    if (!id) return;
    const groups = this.groups();
    for (let g = 0; g < groups.length; g++) {
      for (let c = 0; c < groups[g].cards.length; c++) {
        const card = groups[g].cards[c];
        if (card.id !== id) continue;
        if (!card.soon) card.run();
        return;
      }
    }
  }

  private hiddenCount(kind: CategoryKind): number {
    if (kind === 'live') return this.handlers.liveCategories().filter((row) => row.hidden).length;
    return StorageService.getHiddenCategories(kind).length;
  }

  private hideCard(id: string, title: TextMessageKey, kind: CategoryKind): Card {
    const count = this.hiddenCount(kind);
    return {
      id,
      icon: EYE_OFF_ICON,
      title,
      subtitle: () => (count > 0 ? tp('prefs.hiddenCount', count) : t('prefs.allVisible')),
      desc: 'prefs.desc.hideCategories',
      ok: 'open',
      on: () => count > 0,
      run: () => { void this.openPicker(id, title, kind); },
    };
  }

  private async openPicker(cardId: string, title: TextMessageKey, kind: CategoryKind): Promise<void> {
    const picker: Picker = { kind, title, rows: [], loading: kind !== 'live', cardId };
    this.picker = picker;
    if (kind === 'live') picker.rows = this.handlers.liveCategories();
    this.render();
    this.focusPickerStart();
    if (kind === 'live') return;
    let names: string[] | null = null;
    try {
      names = await this.handlers.catalogCategories(kind);
    } catch {
      names = null;
    }
    if (this.picker !== picker) return;
    const hidden = StorageService.getHiddenCategories(kind);
    // A hidden category stays listed even when this access no longer has it,
    // so it can always be shown again.
    const all = (names ?? []).slice();
    hidden.forEach((name) => { if (all.indexOf(name) === -1) all.push(name); });
    picker.rows = all.map((name) => ({ key: name, label: name, hidden: hidden.indexOf(name) !== -1 }));
    picker.loading = false;
    this.render();
    this.focusPickerStart();
  }

  private focusPickerStart(): void {
    const first = this.container.querySelector<HTMLElement>('.prefs-row[data-focusable]')
      ?? this.container.querySelector<HTMLElement>('[data-prefs-action="back"]');
    if (first) this.nav.focus(first);
  }

  private toggleRow(key: string): void {
    const picker = this.picker;
    if (!picker) return;
    const row = picker.rows.filter((item) => item.key === key)[0];
    if (!row) return;
    row.hidden = !row.hidden;
    if (picker.kind === 'live') {
      this.handlers.toggleLiveCategory(key);
    } else {
      StorageService.setHiddenCategories(
        picker.kind,
        picker.rows.filter((item) => item.hidden).map((item) => item.key),
      );
    }
    this.changedKinds[picker.kind] = true;
    this.render();
  }

  private closePicker(): void {
    const cardId = this.picker?.cardId ?? '';
    this.picker = null;
    this.flushCategoryChanges();
    this.render();
    const card = this.container.querySelector<HTMLElement>(`[data-card-id="${cardId}"]`);
    if (card) this.nav.focus(card);
  }

  // Told once, when the list is left, not on every row that is flipped.
  private flushCategoryChanges(): void {
    const kinds = Object.keys(this.changedKinds) as CategoryKind[];
    this.changedKinds = {};
    kinds.forEach((kind) => this.handlers.onCategoriesChanged(kind));
  }

  private confirm(title: string, message: string, onConfirm: () => void): void {
    this.prompt.show({
      title,
      message,
      confirmLabel: t('prefs.clear'),
      cancelLabel: t('common.cancel'),
      onConfirm: () => {
        this.prompt.hide();
        onConfirm();
        this.render();
      },
      onCancel: () => this.prompt.hide(),
    });
  }

  private cycleLanguage(): void {
    const order: Array<'system' | 'pt-BR' | 'en'> = ['system', 'pt-BR', 'en'];
    const current = StorageService.getLocalePreference();
    const next = order[(order.indexOf(current as 'system' | 'pt-BR' | 'en') + 1) % order.length];
    StorageService.setLocalePreference(next);
    this.handlers.onLocaleChanged();
    this.render();
  }

  private languageLabel(): string {
    const preference = StorageService.getLocalePreference();
    if (preference === 'system') return t('settings.languageSystem');
    const option = localeOptions().filter((item) => item.value === preference)[0];
    return option ? option.label : preference;
  }

  // Correction for a TV whose clock is set wrong (commonly ±1h): OK walks the
  // cycle below. shortcut: fixed ±1h/±30min steps; grow the list if a customer
  // ever needs more than an hour.
  private cycleClockOffset(): void {
    const order = [0, 60, -60, 30, -30];
    const current = StorageService.getClockOffsetMinutes();
    const index = order.indexOf(current);
    const next = order[(index === -1 ? 0 : index + 1) % order.length];
    StorageService.setClockOffsetMinutes(next);
    this.handlers.onTimeFormatChanged();
    this.render();
  }

  private clockOffsetLabel(): string {
    const minutes = StorageService.getClockOffsetMinutes();
    if (minutes === 0) return t('prefs.clockAdjustOff');
    const sign = minutes > 0 ? '+' : '−';
    const abs = Math.abs(minutes);
    return abs % 60 === 0 ? `${sign}${abs / 60} h` : `${sign}${abs} min`;
  }

  private toggleRefresh(): void {
    const on = StorageService.getPlaylistRefreshIntervalHours() > 0;
    const hours = on ? 0 : CONFIG.DEFAULT_PLAYLIST_REFRESH_INTERVAL_MS / (60 * 60 * 1000);
    StorageService.setPlaylistRefreshIntervalHours(hours);
    StorageService.setEpgRefreshIntervalHours(
      on ? 0 : CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS / (60 * 60 * 1000),
    );
    this.handlers.onRefreshChanged();
    this.render();
  }

  // Off stops sync at once, without waiting for the next heartbeat; on lets that pulse
  // turn it back on, since only the panel knows whether this account syncs at all.
  private toggleCloudSync(): void {
    const on = !StorageService.getCloudSync();
    StorageService.setCloudSync(on);
    if (!on) WatchProgressSync.setEnabled(false);
    this.render();
  }

  private historyCard(
    id: string,
    title: TextMessageKey,
    count: number,
    unit: 'prefs.channelCount' | 'prefs.movieCount' | 'prefs.episodeCount',
    clear: () => void,
  ): Card {
    return {
      id,
      icon: TRASH_ICON,
      title,
      subtitle: () => (count > 0 ? tp(unit, count) : t('prefs.empty')),
      desc: 'prefs.desc.clearHistory',
      ok: 'clear',
      run: () => {
        if (count === 0) return;
        this.confirm(t(title), t('prefs.clearConfirm'), () => {
          clear();
          this.handlers.onHistoryCleared();
        });
      },
    };
  }

  private groups(): Group[] {
    const refreshOn = StorageService.getPlaylistRefreshIntervalHours() > 0;
    const subtitles = StorageService.getOnlineSubtitleConfig();
    const subtitlesReady = !!(subtitles.subdl.apiKey || subtitles.assrt.apiKey || subtitles.opensubtitles.apiKey);
    const reminders = this.handlers.reminderCount();
    return [
      {
        title: 'prefs.group.device',
        cards: [
          {
            id: 'device-info',
            icon: INFO_ICON,
            title: 'prefs.deviceInfo',
            subtitle: () => this.accountStatus(),
            desc: 'prefs.desc.deviceInfo',
            ok: 'none',
            run: () => {},
          },
        ],
      },
      {
        title: 'prefs.group.privacy',
        cards: [
          {
            id: 'parental',
            icon: LOCK_ICON,
            title: 'prefs.parental',
            subtitle: () => t(this.handlers.parentalEnabled() ? 'prefs.parentalOn' : 'prefs.parentalOff'),
            desc: 'prefs.desc.parental',
            ok: 'change',
            on: () => this.handlers.parentalEnabled(),
            run: () => this.handlers.onToggleParental(),
          },
          {
            id: 'language',
            icon: GLOBE_ICON,
            title: 'prefs.language',
            subtitle: () => this.languageLabel(),
            desc: 'prefs.desc.language',
            ok: 'change',
            run: () => this.cycleLanguage(),
          },
          {
            id: 'subtitles',
            icon: CAPTIONS_ICON,
            title: 'prefs.subtitles',
            subtitle: () => (subtitlesReady
              ? (subtitles.preferredLanguage || t('prefs.configured'))
              : t('prefs.notConfigured')),
            desc: 'prefs.desc.subtitles',
            ok: 'open',
            run: () => this.handlers.onOpenPane('subtitles'),
          },
          this.hideCard('hide-live', 'prefs.hideLive', 'live'),
          this.hideCard('hide-movies', 'prefs.hideMovies', 'vod'),
          this.hideCard('hide-series', 'prefs.hideSeries', 'series'),
        ],
      },
      {
        title: 'prefs.group.history',
        cards: [
          this.historyCard(
            'clear-channels', 'prefs.clearChannels',
            StorageService.getRecentlyWatchedLive().length, 'prefs.channelCount',
            () => StorageService.clearRecentlyWatched(),
          ),
          this.historyCard(
            'clear-movies', 'prefs.clearMovies',
            StorageService.countResume('vod'), 'prefs.movieCount',
            () => StorageService.clearResumeKind('vod'),
          ),
          this.historyCard(
            'clear-series', 'prefs.clearSeries',
            StorageService.countResume('episode'), 'prefs.episodeCount',
            () => StorageService.clearResumeKind('episode'),
          ),
          {
            id: 'data',
            icon: DATABASE_ICON,
            title: 'settings.dataManagement',
            subtitle: () => t('prefs.dataHint'),
            desc: 'prefs.desc.data',
            ok: 'open',
            run: () => this.handlers.onOpenPane('data'),
          },
        ],
      },
      {
        title: 'prefs.group.playback',
        cards: [
          {
            id: 'time-format',
            icon: CLOCK_ICON,
            title: 'prefs.timeFormat',
            subtitle: () => t(StorageService.getTimeFormat() === '12h' ? 'prefs.time12' : 'prefs.time24'),
            desc: 'prefs.desc.timeFormat',
            ok: 'change',
            run: () => {
              StorageService.setTimeFormat(StorageService.getTimeFormat() === '12h' ? '24h' : '12h');
              this.handlers.onTimeFormatChanged();
              this.render();
            },
          },
          {
            id: 'clock-adjust',
            icon: CLOCK_ICON,
            title: 'prefs.clockAdjust',
            subtitle: () => this.clockOffsetLabel(),
            desc: 'prefs.desc.clockAdjust',
            ok: 'change',
            on: () => StorageService.getClockOffsetMinutes() !== 0,
            run: () => this.cycleClockOffset(),
          },
          {
            id: 'auto-refresh',
            icon: REFRESH_ICON,
            title: 'prefs.autoRefresh',
            subtitle: () => t(refreshOn ? 'prefs.enabled' : 'prefs.disabled'),
            desc: 'prefs.desc.autoRefresh',
            ok: 'change',
            on: () => refreshOn,
            run: () => this.toggleRefresh(),
          },
          {
            id: 'playback',
            icon: PLAYBACK_ICON,
            title: 'settings.playback',
            subtitle: () => t('prefs.playbackHint'),
            desc: 'prefs.desc.playback',
            ok: 'open',
            run: () => this.handlers.onOpenPane('playback'),
          },
          {
            id: 'cloud',
            icon: CLOUD_ICON,
            title: 'prefs.cloudSync',
            subtitle: () => {
              // The switch is the user's wish; whether sync actually runs is the
              // panel's call (heartbeat `sync`: device linked to a portal account).
              if (!StorageService.getCloudSync()) return t('prefs.disabled');
              return t(WatchProgressSync.isEnabled() ? 'prefs.cloudLinked' : 'prefs.cloudWaiting');
            },
            desc: 'prefs.desc.cloud',
            ok: 'change',
            on: () => StorageService.getCloudSync(),
            run: () => this.toggleCloudSync(),
          },
        ],
      },
      {
        title: 'prefs.group.system',
        cards: [
          {
            id: 'stream',
            icon: SOURCES_ICON,
            title: 'settings.sources',
            subtitle: () => t('prefs.streamHint'),
            desc: 'prefs.desc.stream',
            ok: 'open',
            run: () => this.handlers.onOpenPane('sources'),
          },
          {
            id: 'health',
            icon: CHECK_ICON,
            title: 'settings.channelHealth',
            subtitle: () => t('prefs.healthHint'),
            desc: 'prefs.desc.health',
            ok: 'open',
            run: () => this.handlers.onOpenPane('channels'),
          },
          {
            id: 'guide',
            icon: GUIDE_ICON,
            title: 'settings.guide',
            subtitle: () => t('prefs.guideHint'),
            desc: 'prefs.desc.guide',
            ok: 'open',
            run: () => this.handlers.onOpenPane('guide'),
          },
          {
            id: 'appearance',
            icon: APPEARANCE_ICON,
            title: 'settings.appearance',
            subtitle: () => t('prefs.appearanceHint'),
            desc: 'prefs.desc.appearance',
            ok: 'open',
            run: () => this.handlers.onOpenPane('appearance'),
          },
          {
            id: 'reminders',
            icon: BELL_ICON,
            title: 'prefs.reminders',
            subtitle: () => (reminders > 0 ? tp('prefs.reminderCount', reminders) : t('prefs.empty')),
            desc: 'prefs.desc.reminders',
            ok: 'open',
            run: () => this.handlers.onOpenReminders(),
          },
          {
            id: 'clock',
            icon: CLOCK_ICON,
            title: 'prefs.timezone',
            subtitle: () => t('prefs.timezoneHint'),
            desc: 'prefs.desc.clock',
            ok: 'open',
            run: () => this.handlers.onOpenPane('guide'),
          },
        ],
      },
    ];
  }

  private card(card: Card): Safe {
    const on = card.on ? card.on() : null;
    return html`
      <button class="prefs-card ${on ? 'is-on' : ''} ${card.soon ? 'is-soon' : ''}" data-focusable
              data-key="card:${card.id}" data-card-id="${card.id}" aria-disabled="${String(!!card.soon)}">
        <span class="prefs-card-icon">${raw(card.icon)}</span>
        <span class="prefs-card-text">
          <span class="prefs-card-title">${t(card.title)}</span>
          <span class="prefs-card-subtitle" id="prefs-value-${card.id}">${card.subtitle()}</span>
        </span>
        ${on === null ? '' : html`
          <span class="prefs-switch ${on ? 'is-on' : ''}">
            <span class="prefs-switch-dot"></span><span>${t(on ? 'prefs.on' : 'prefs.off')}</span>
          </span>`}
      </button>`;
  }

  // The right-hand pane mirrors the menu focus; only a card focus changes it,
  // so walking up to the Back button keeps the last description on screen.
  private onMenuFocus(el: HTMLElement | null): void {
    const key = el?.dataset.key ?? '';
    if (key.indexOf('card:') !== 0) return;
    const id = key.slice(5);
    if (id === this.detailId) return;
    this.detailId = id;
    this.renderDetailPane();
  }

  private renderDetailPane(): void {
    const pane = this.container.querySelector<HTMLElement>('.prefs-detail');
    if (pane) morph(pane, this.detailBody());
  }

  private fetchSystemInfo(): void {
    if (this.sysInfoRequested || !isLunaAvailable()) return;
    this.sysInfoRequested = true;
    lunaRequest<SystemInfoResponse>('luna://com.webos.service.tv.systemproperty', {
      method: 'getSystemInfo',
      parameters: { keys: ['modelName', 'sdkVersion', 'firmwareVersion'] },
      onSuccess: (response) => {
        this.sysInfo = {
          model: (response.modelName ?? '').trim(),
          system: (response.sdkVersion ?? response.firmwareVersion ?? '').trim(),
        };
        if (this.opened && !this.picker) this.renderDetailPane();
      },
    });
  }

  private accountStatus(): string {
    const snapshot = ActivationService.snapshot;
    if (snapshot.status === 'active') {
      if (snapshot.lifetime) return `${t('access.status.active')} · ${t('access.detail.lifetime')}`;
      const date = panelDate(snapshot.expiryDate);
      return date ? t('prefs.activeUntil', { date: shortDate(date) }) : t('access.status.active');
    }
    return t(`access.status.${snapshot.status}` as TextMessageKey);
  }

  private listName(): string {
    const fromPanel = ActivationService.snapshot.playlistName;
    if (fromPanel) return fromPanel;
    const enabled = StorageService.getPlaylists().filter(isSourceEnabled);
    return enabled.length ? (enabled[0].name || enabled[0].url) : '—';
  }

  private detailCard(): Card {
    const groups = this.groups();
    for (let g = 0; g < groups.length; g++) {
      for (let c = 0; c < groups[g].cards.length; c++) {
        if (groups[g].cards[c].id === this.detailId) return groups[g].cards[c];
      }
    }
    return groups[0].cards[0];
  }

  private infoRow(label: string, value: string, id = ''): Safe {
    return html`
      <div class="prefs-info-row">
        <span class="prefs-info-label">${label}</span>
        <span class="prefs-info-value" ${id ? raw(`id="${id}"`) : ''}>${value}</span>
      </div>`;
  }

  private deviceDetailBody(): Safe {
    const snapshot = ActivationService.snapshot;
    const dash = (value: string) => value || '—';
    return html`
      <h2 class="prefs-detail-title">${t('prefs.deviceInfo')}</h2>
      <div class="prefs-info-section">${t('prefs.section.account')}</div>
      ${this.infoRow(t('prefs.status'), this.accountStatus())}
      <div class="prefs-info-section">${t('prefs.section.device')}</div>
      ${this.infoRow(t('prefs.mac'), dash(snapshot.deviceId), 'prefs-mac')}
      ${this.infoRow(t('prefs.deviceKey'), snapshot.manageKey ? formatKey(snapshot.manageKey) : '—', 'prefs-key')}
      ${this.infoRow(t('prefs.model'), dash(this.sysInfo?.model ?? ''))}
      ${this.infoRow(t('prefs.system'), this.sysInfo?.system ? `webOS ${this.sysInfo.system}` : 'webOS')}
      ${this.infoRow(t('prefs.appVersion'), CONFIG.VERSION)}
      <div class="prefs-info-section">${t('prefs.section.list')}</div>
      ${this.infoRow(t('prefs.listInUse'), this.listName())}
    `;
  }

  private detailBody(): Safe {
    const card = this.detailCard();
    if (card.id === 'device-info') return this.deviceDetailBody();
    const on = card.on ? card.on() : null;
    return html`
      <h2 class="prefs-detail-title">${t(card.title)}</h2>
      <p class="prefs-detail-desc">${t(card.desc)}</p>
      <div class="prefs-info-section">${t('prefs.currentValue')}</div>
      <div class="prefs-info-row">
        <span class="prefs-info-value prefs-detail-value">${card.subtitle()}</span>
        ${on === null ? '' : html`
          <span class="prefs-switch ${on ? 'is-on' : ''}">
            <span class="prefs-switch-dot"></span><span>${t(on ? 'prefs.on' : 'prefs.off')}</span>
          </span>`}
      </div>
      ${card.ok === 'none' ? '' : html`<div class="prefs-detail-ok">${t(OK_HINTS[card.ok])}</div>`}
    `;
  }

  private pickerBody(picker: Picker): Safe {
    return html`
      <header class="prefs-head" data-key="picker-head">
        <button class="prefs-back" data-focusable data-key="prefs-back" data-prefs-action="back"
                aria-label="${t('common.back')}">${raw(CHEVRON_LEFT_ICON)}</button>
        <div class="prefs-head-text">
          <div class="prefs-eyebrow">${t('common.settings')}</div>
          <h1 class="prefs-title">${t(picker.title)}</h1>
        </div>
      </header>
      <p class="prefs-picker-hint" data-key="picker-hint">${t('prefs.pickerHint')}</p>
      ${picker.loading
        ? html`<p class="prefs-picker-empty" data-key="picker-loading">${t('prefs.pickerLoading')}</p>`
        : picker.rows.length === 0
          ? html`<p class="prefs-picker-empty" data-key="picker-empty">${
              t(picker.kind === 'live' ? 'prefs.pickerEmpty' : 'prefs.noCatalog')}</p>`
          : html`
            <div class="prefs-rows" data-key="picker-rows" data-nav-container>
              ${picker.rows.map((row) => html`
                <button class="prefs-row ${row.hidden ? 'is-hidden' : ''}" data-focusable
                        data-key="row:${row.key}" data-row-key="${row.key}">
                  <span class="prefs-row-name">${row.label}</span>
                  <span class="prefs-switch ${row.hidden ? 'is-on' : ''}">
                    <span class="prefs-switch-dot"></span><span>${t(row.hidden ? 'prefs.hidden' : 'prefs.visible')}</span>
                  </span>
                </button>`)}
            </div>`}
    `;
  }

  private render(): void {
    const focusedKey = this.nav.focused?.dataset.key ?? '';
    if (this.picker) {
      morph(this.container, html`
        <div class="prefs-view prefs-view-picker">
          <div class="prefs-scroll">${this.pickerBody(this.picker)}</div>
        </div>
      `);
      this.refocus(focusedKey);
      return;
    }
    morph(this.container, html`
      <div class="prefs-view prefs-view-split">
        <div class="prefs-menu-col">
          <header class="prefs-head">
            <button class="prefs-back" data-focusable data-key="prefs-back" data-prefs-action="back"
                    aria-label="${t('common.back')}">${raw(CHEVRON_LEFT_ICON)}</button>
            <div class="prefs-head-text">
              <div class="prefs-eyebrow">${t('prefs.eyebrow', { version: CONFIG.VERSION })}</div>
              <h1 class="prefs-title">${t('common.settings')}</h1>
            </div>
          </header>
          <div class="prefs-scroll">
            ${this.groups().map((group) => html`
              <section class="prefs-group" data-key="group:${group.title}">
                <div class="prefs-group-head">
                  <span class="prefs-group-title">${t(group.title)}</span>
                  <span class="prefs-group-rule"></span>
                </div>
                <div class="prefs-grid" data-nav-container>
                  ${group.cards.map((card) => this.card(card))}
                </div>
              </section>`)}
          </div>
        </div>
        <aside class="prefs-detail">${this.detailBody()}</aside>
      </div>
    `);
    this.refocus(focusedKey);
  }

  // morph rewrites the class attribute, which drops the focus ring SpatialNav put there.
  private refocus(key: string): void {
    if (!key) return;
    const again = this.container.querySelector<HTMLElement>(`[data-key="${key}"][data-focusable]`);
    if (again) this.nav.focus(again);
  }
}
