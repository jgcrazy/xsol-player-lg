import type { Action, PlaylistEntry, SeriesCategory, SeriesItem, SeriesInfo, Episode, ResumeKind, VodQueueItem, WatchlistEntry } from '../types';
import { html, raw, Safe } from '../utils/dom';
import { morph } from '../utils/morph';
import { StorageService } from '../services/storage-service';
import { FavoritesSync } from '../services/xsol/favorites-sync';
import { loadAllSeries, loadSeriesCategories, loadSeries, loadSeriesInfo } from '../services/xtream-catalog';
import { xtreamEpisodeUrl, type XtreamCredentials } from '../utils/xtream-url';
import { CatalogView, type CatalogHandlers, type CatalogItemMeta } from './catalog-view';
import { PLAY_ICON, watchlistIcon } from './icons';
import { showToast } from './toast';
import { t } from '../i18n';
import { VirtualList } from '../utils/virtual-list';
import { createLogger } from '../utils/logger';

const log = createLogger('Series');

const RESUME_ID_PREFIX = 'resume:';
const EPISODE_GAP = 16;
const EPISODE_NO_PLOT_ESTIMATE = 138;
const EPISODE_PLOT_ESTIMATE = 216;
const EPISODE_OVERSCAN = 5;
// The whole detail page scrolls, so the fallback is the page viewport, not the
// space left under the header.
const EPISODE_VIEWPORT_FALLBACK = 984;

// The Series section: the shared browse screen (categories, featured card,
// poster grid) and a detail screen with a season selector over an episode
// list. The browse and navigation machinery lives in CatalogView.
export class Series extends CatalogView<SeriesCategory, SeriesItem> {
  protected get kicker(): string { return t('common.series'); }
  protected readonly resumeKind: ResumeKind = 'episode';
  protected get emptyMessage(): string { return t('catalog.noSeries'); }
  protected get gridEmptyMessage(): string { return t('catalog.noSeriesCategory'); }
  protected get searchPlaceholder(): string { return t('catalog.searchSeries'); }
  protected readonly hiddenKind = 'series' as const;

  private currentSeries: SeriesItem | null = null;
  private currentInfo: SeriesInfo | null = null;
  private selectedSeason = 0;
  private detailLoading = false;
  private episodeFocusIndex = 0;
  private episodeSource: Episode[] | null = null;
  private measuredEpisodes = new Set<number>();
  private detailController: AbortController | null = null;
  private readonly episodeVirtualizer = new VirtualList({
    overscan: EPISODE_OVERSCAN,
    fallbackViewportSize: EPISODE_VIEWPORT_FALLBACK,
  });
  private episodeScrollFrame: number | null = null;

  constructor(container: HTMLElement, handlers: CatalogHandlers) {
    super(container, handlers);
  }

  protected loadCategories(
    account: PlaylistEntry,
    signal: AbortSignal,
  ): Promise<SeriesCategory[]> {
    return loadSeriesCategories(account, signal);
  }
  protected loadItems(
    account: PlaylistEntry,
    categoryId: string,
    signal: AbortSignal,
  ): Promise<SeriesItem[]> {
    return loadSeries(account, categoryId, signal);
  }
  protected loadAllItems(account: PlaylistEntry, signal: AbortSignal): Promise<SeriesItem[]> {
    return loadAllSeries(account, signal);
  }
  protected itemMeta(s: SeriesItem): CatalogItemMeta {
    return { rating: s.rating, year: s.year ?? 0, addedAt: s.addedAt ?? 0 };
  }
  protected async itemPlot(s: SeriesItem, signal: AbortSignal): Promise<string> {
    if (!this.account) return '';
    const info = await loadSeriesInfo(this.account, s.seriesId, signal);
    return info?.plot ?? '';
  }
  protected itemId(s: SeriesItem): string { return s.seriesId; }
  protected itemName(s: SeriesItem): string { return s.name; }
  protected itemPoster(s: SeriesItem): string { return s.poster; }
  protected itemCategoryId(s: SeriesItem): string { return s.categoryId; }
  protected clearDetail(): void {
    this.detailController?.abort();
    this.detailController = null;
    this.currentSeries = null;
  }
  protected onRequestSessionReset(): void {
    this.detailController?.abort();
    this.detailController = null;
  }

  // A resume entry names an episode, not its series, so "Continue watching"
  // lists the episodes themselves under an id that cannot collide with a series.
  protected continueItems(): SeriesItem[] {
    return this.resume.map((r) => ({
      accountId: r.accountId,
      seriesId: RESUME_ID_PREFIX + r.itemId,
      name: r.name,
      poster: r.poster,
      rating: '',
      categoryId: '',
    }));
  }

  protected favoriteItems(): SeriesItem[] {
    return StorageService.getWatchlist(this.account!.id, 'series')
      .map((entry) => this.watchlistEntryToSeries(entry));
  }

  protected isFavorite(series: SeriesItem): boolean {
    return StorageService.isWatchlisted(this.account!.id, 'series', series.seriesId);
  }

  protected toggleFavorite(series: SeriesItem): boolean {
    if (series.seriesId.indexOf(RESUME_ID_PREFIX) === 0) return false;
    const added = this.storeWatchlistToggle(series, series.poster, series.rating);
    showToast(t(added ? 'catalog.watchlistAdded' : 'catalog.watchlistRemoved'));
    return added;
  }

  // An episode in progress resumes; a series opens on its episodes.
  protected playFeatured(series: SeriesItem): void {
    this.openTile(series);
  }

  protected openTile(series: SeriesItem): void {
    if (series.seriesId.indexOf(RESUME_ID_PREFIX) === 0) {
      void this.playResume(series.seriesId.slice(RESUME_ID_PREFIX.length));
      return;
    }
    void this.openDetail(series);
  }

  /** Ver o funil equivalente em movies.ts: a sincronia fica aqui. */
  private storeWatchlistToggle(series: SeriesItem, poster: string, rating: string): boolean {
    const added = StorageService.toggleWatchlist({
      accountId: this.account!.id,
      kind: 'series',
      itemId: series.seriesId,
      name: series.name,
      poster,
      rating,
      categoryId: series.categoryId,
      addedAt: Date.now(),
    });
    FavoritesSync.trackWatchlist(
      this.account!.id, 'series', series.seriesId, !added, { name: series.name, poster },
    );
    return added;
  }

  private watchlistEntryToSeries(entry: WatchlistEntry): SeriesItem {
    return {
      accountId: entry.accountId,
      seriesId: entry.itemId,
      name: entry.name,
      poster: entry.poster,
      rating: entry.rating,
      categoryId: entry.categoryId,
    };
  }

  protected selectExtra(el: HTMLElement): boolean {
    if (el.dataset.action === 'watchlist') { this.toggleWatchlist(); return true; }
    if (el.dataset.action === 'play-episode') {
      const target = this.playTarget();
      if (target) this.playEpisode(target.ep.id);
      return true;
    }
    if (el.dataset.season !== undefined) { this.selectSeason(Number(el.dataset.season)); return true; }
    if (el.dataset.episodeId !== undefined) { this.playEpisode(el.dataset.episodeId); return true; }
    return false;
  }

  private toggleWatchlist(): void {
    const series = this.currentSeries;
    if (!series || !this.account) return;
    const poster = this.currentInfo?.poster || series.poster;
    const added = this.storeWatchlistToggle(
      series,
      poster,
      this.currentInfo?.rating || series.rating,
    );
    showToast(t(added ? 'catalog.watchlistAdded' : 'catalog.watchlistRemoved'));
    this.renderDetail();
  }

  protected async openDetail(series: SeriesItem): Promise<void> {
    const account = this.account;
    if (!account || !this.requestSignal) return;
    this.detailController?.abort();
    this.detailController = new AbortController();
    const signal = this.detailController.signal;
    this.currentSeries = series;
    this.mode = 'detail';
    this.currentInfo = null;
    this.selectedSeason = 0;
    this.episodeFocusIndex = 0;
    this.episodeSource = null;
    this.episodeVirtualizer.setScrollOffset(0);
    this.detailLoading = true;
    this.renderDetail();
    try {
      this.currentInfo = await loadSeriesInfo(account, series.seriesId, signal);
    } catch (err) {
      if (!this.requestFailed('Series detail load', err, signal)) return;
      this.currentInfo = null;
    }
    if (this.mode === 'detail' && this.currentSeries === series) {
      this.detailLoading = false;
      this.selectedSeason = this.currentInfo?.seasons[0] ?? 0;
      this.renderDetail();
      // The shortcut only exists once the episodes arrive; OK should land on it.
      const shortcut = this.container.querySelector<HTMLElement>('[data-key="play-episode"]');
      if (shortcut && this.nav.focused?.dataset.key === 'watchlist') this.nav.focus(shortcut);
    }
  }

  private selectSeason(season: number): void {
    this.selectedSeason = season;
    this.episodeFocusIndex = 0;
    this.episodeSource = null;
    this.episodeVirtualizer.setScrollOffset(0);
    this.renderDetail();
  }

  private findEpisode(episodeId: string): Episode | null {
    const info = this.currentInfo;
    if (!info) return null;
    for (const season of info.seasons) {
      const ep = (info.episodesBySeason[season] ?? []).find((e) => e.id === episodeId);
      if (ep) return ep;
    }
    return null;
  }

  // The detail's shortcut: the most recently watched episode of this series,
  // or its first episode when nothing is in progress.
  private playTarget(): { ep: Episode; resume: boolean } | null {
    const info = this.currentInfo;
    const a = this.account;
    if (!info || !a) return null;
    const saved = StorageService.getResumeList(a.id);
    for (let i = 0; i < saved.length; i++) {
      const ep = saved[i].kind === 'episode' ? this.findEpisode(saved[i].itemId) : null;
      if (ep) return { ep, resume: true };
    }
    for (const season of info.seasons) {
      const first = (info.episodesBySeason[season] ?? [])[0];
      if (first) return { ep: first, resume: false };
    }
    return null;
  }

  private episodeLabel(series: SeriesItem, ep: Episode): string {
    const code = `S${ep.season}E${ep.episode}`;
    if (!series.name) return ep.title ? `${code} — ${ep.title}` : code;
    return ep.title ? `${series.name} — ${code} — ${ep.title}` : `${series.name} — ${code}`;
  }

  private episodePlayback(series: SeriesItem, ep: Episode): VodQueueItem {
    const a = this.account!;
    return {
      url: xtreamEpisodeUrl(this.creds(), ep.id, ep.containerExtension || 'mp4'),
      title: this.episodeLabel(series, ep),
      poster: ep.poster || series.poster,
      accountId: a.id,
      itemId: ep.id,
      kind: 'episode',
      subtitles: ep.subtitles,
      searchMeta: { season: ep.season, episode: ep.episode },
      watchlistOwner: { kind: 'series', itemId: series.seriesId },
      seriesName: series.name || undefined,
    };
  }

  private episodesAfter(episodeId: string, series: SeriesItem, info = this.currentInfo): VodQueueItem[] {
    if (!info) return [];
    const episodes = info.seasons.reduce<Episode[]>(
      (all, season) => all.concat(info.episodesBySeason[season] ?? []), []);
    const index = episodes.findIndex((ep) => ep.id === episodeId);
    return index < 0 ? [] : episodes.slice(index + 1).map((ep) => this.episodePlayback(series, ep));
  }

  private playEpisode(episodeId: string): void {
    const ep = this.findEpisode(episodeId);
    const series = this.currentSeries;
    const a = this.account;
    if (!ep || !series || !a) return;
    const saved = StorageService.getResume(a.id, 'episode', ep.id);
    this.handlers.onPlayVod({
      ...this.episodePlayback(series, ep),
      resumeSecs: saved ? saved.position : 0,
      episodeQueue: this.episodesAfter(ep.id, series),
    });
  }

  private creds(): XtreamCredentials {
    const a = this.account!;
    return { baseUrl: a.url, username: a.xtream!.username, password: a.xtream!.password };
  }

  // A Continue-rail tile carries only the resume entry (episode id + composed
  // label + poster + stored container extension), not the owning series, so it
  // resumes the episode directly using the stored ext (falling back to mp4).
  private async playResume(episodeId: string): Promise<void> {
    const a = this.account;
    const r = this.resume.find((e) => e.itemId === episodeId);
    if (!a || !r) return;
    let queue = r.episodeQueue;
    // Progress synced from another screen arrives without the queue; rebuild it
    // so the episode still rolls into the next one.
    if (!queue && r.watchlistOwner?.kind === 'series') {
      const seriesId = r.watchlistOwner.itemId;
      try {
        const info = await loadSeriesInfo(a, seriesId, this.requestSignal ?? undefined);
        const series = { accountId: a.id, seriesId, name: r.seriesName ?? '', poster: r.poster, rating: '', categoryId: '' };
        queue = this.episodesAfter(r.itemId, series, info);
      } catch (err) {
        log.warn('Next-episode queue unavailable', err);
      }
      if (this.account !== a) return;
    }
    this.handlers.onPlayVod({
      url: xtreamEpisodeUrl(this.creds(), r.itemId, r.ext || 'mp4'),
      title: r.name,
      poster: r.poster,
      accountId: a.id,
      itemId: r.itemId,
      kind: 'episode',
      resumeSecs: r.position,
      subtitles: [],
      episodeQueue: queue,
      watchlistOwner: r.watchlistOwner,
      seriesName: r.seriesName,
      searchMeta: r.season !== undefined && r.episode !== undefined ? { season: r.season, episode: r.episode } : undefined,
    });
  }

  private episodeRow(accountId: string, ep: Episode): Safe {
    const saved = StorageService.getResume(accountId, 'episode', ep.id);
    const mins = ep.durationSecs > 0 ? t('catalog.minutes', { count: Math.floor(ep.durationSecs / 60) }) : '';
    return html`
      <div class="episode-row" data-focusable data-key="ep:${ep.id}" data-episode-id="${ep.id}">
        <span class="episode-badge">${raw(PLAY_ICON)}</span>
        <div class="episode-body">
          <div class="episode-title">
            <span class="episode-num">E${ep.episode}</span>
            <span class="episode-name">${ep.title}</span>
            ${saved ? html`<span class="episode-resume">${t('common.resume')}</span>` : ''}
          </div>
          ${mins ? html`<div class="episode-meta">${mins}</div>` : ''}
          ${ep.plot ? html`<p class="episode-plot">${ep.plot}</p>` : ''}
        </div>
      </div>
    `;
  }

  protected renderDetail(restoreFocus = true): void {
    const series = this.currentSeries;
    const a = this.account;
    if (!series || !a) return;
    const info = this.currentInfo;
    const episodes = info ? (info.episodesBySeason[this.selectedSeason] ?? []) : [];
    const poster = info?.poster || series.poster;
    const year = info?.year ? String(info.year) : '';
    const mins = info && info.episodeRunTimeMins > 0
      ? t('catalog.minutes', { count: info.episodeRunTimeMins })
      : '';
    const meta = [year, mins, info?.genre, info?.rating || series.rating]
      .filter((value) => !!value);
    if (episodes !== this.episodeSource) {
      this.episodeSource = episodes;
      this.measuredEpisodes.clear();
      this.episodeVirtualizer.setItemSizes(episodes.map(ep =>
        ep.plot ? EPISODE_PLOT_ESTIMATE : EPISODE_NO_PLOT_ESTIMATE));
    }
    const prevKey = this.nav.focused?.getAttribute('data-key') ?? null;
    const watchlisted = StorageService.isWatchlisted(a.id, 'series', series.seriesId);
    const target = this.playTarget();
    const previousScroller = this.container.querySelector<HTMLElement>('.series-detail');
    const previousEpisodes = this.container.querySelector<HTMLElement>('.series-episodes');
    this.episodeVirtualizer.setLeadingSize(
      this.episodeListStart(previousScroller, previousEpisodes),
    );
    if (restoreFocus && previousScroller) {
      this.episodeVirtualizer.setScrollOffset(previousScroller.scrollTop);
    }
    const episodeViewport = previousScroller?.clientHeight || EPISODE_VIEWPORT_FALLBACK;
    const focusedEpisodeIndex = this.nav.focused
      ?.closest<HTMLElement>('[data-episode-index]')
      ?.dataset.episodeIndex;
    if (restoreFocus && focusedEpisodeIndex !== undefined) {
      this.episodeFocusIndex = parseInt(focusedEpisodeIndex, 10);
    }
    this.episodeFocusIndex = Math.max(0, Math.min(this.episodeFocusIndex, episodes.length - 1));
    if (restoreFocus && prevKey?.indexOf('ep:') === 0 && episodes.length) {
      this.episodeVirtualizer.ensureVisible(this.episodeFocusIndex, episodeViewport);
    }
    const episodeRange = this.episodeVirtualizer.getRange(episodes.length, episodeViewport);

    morph(this.container, html`
      <div class="catalog-view series-detail" data-nav-container>
        <div class="series-detail-head">
          <div class="detail-poster-wrap series-detail-poster">${this.posterCell(series.name, poster)}</div>
          <div class="detail-body">
            <h1 class="detail-title">${series.name}</h1>
            ${meta.length ? html`<div class="detail-meta">${meta.join('  ·  ')}</div>` : ''}
            ${info?.plot ? html`<p class="detail-plot">${info.plot}</p>` : ''}
            ${info?.cast ? html`<div class="detail-cast"><span class="detail-label">${t('catalog.cast')}</span> ${info.cast}</div>` : ''}
            ${info?.director ? html`<div class="detail-cast"><span class="detail-label">${t('catalog.director')}</span> ${info.director}</div>` : ''}
            <div class="detail-actions">
              ${target ? html`
                <button class="detail-btn detail-btn-primary" data-focusable data-key="play-episode" data-action="play-episode">
                  <span class="detail-btn-icon">${raw(PLAY_ICON)}</span>
                  <span>${target.resume
                    ? t('catalog.resumeEpisode', { season: target.ep.season, episode: target.ep.episode })
                    : t('catalog.playFirstEpisode')}</span>
                </button>` : ''}
              <button class="detail-btn" data-focusable data-key="watchlist" data-action="watchlist">
                <span class="detail-btn-icon">${raw(watchlistIcon(watchlisted))}</span>
                <span>${t(watchlisted ? 'catalog.removeWatchlist' : 'catalog.addWatchlist')}</span>
              </button>
            </div>
            ${this.detailLoading
              ? html`<p class="catalog-hint">${t('common.loading')}</p>`
              : !info
                ? html`<p class="catalog-hint">${t('catalog.loadEpisodesFailed')}</p>`
                : info.seasons.length === 0
                  ? html`<p class="catalog-hint">${t('catalog.noEpisodes')}</p>`
                  : html`
                  <div class="series-seasons">
                    ${info.seasons.map((n) => html`
                      <button class="series-season-btn ${n === this.selectedSeason ? 'active' : ''}"
                              data-focusable data-key="season:${n}" data-season="${n}">${t('catalog.season', { number: n })}</button>
                    `)}
                  </div>
                `}
          </div>
        </div>
        ${info && info.seasons.length > 0 ? html`
          <div class="series-episodes">
            ${episodes.length === 0
              ? html`<p class="catalog-hint">${t('catalog.noSeasonEpisodes')}</p>`
              : html`
                <div class="series-episodes-spacer"
                     style="height:${this.episodeVirtualizer.getTotalSize(episodes.length)}px">
                  ${episodes.slice(episodeRange.start, episodeRange.end).map((ep, offset) => {
                    const index = episodeRange.start + offset;
                    return html`
                      <div class="series-episode-cell"
                           data-key="episode-cell:${ep.id}"
                           data-episode-index="${index}"
                           style="top:${this.episodeVirtualizer.getItemOffset(index)}px">
                        ${this.episodeRow(a.id, ep)}
                      </div>
                    `;
                  })}
                </div>
              `}
          </div>
        ` : ''}
      </div>
    `);
    const measuredSizes = Array.from(
      this.container.querySelectorAll<HTMLElement>('.series-episode-cell'),
    ).map(cell => ({
      cell,
      index: parseInt(cell.dataset.episodeIndex || '-1', 10),
    })).filter(item => item.index >= 0 && !this.measuredEpisodes.has(item.index))
      .map((item) => {
        this.measuredEpisodes.add(item.index);
        const row = item.cell.querySelector<HTMLElement>('.episode-row');
        return {
          index: item.index,
          size: row ? row.getBoundingClientRect().height + EPISODE_GAP : 0,
        };
      }).filter(item => item.index >= 0 && item.size > EPISODE_GAP);
    if (this.episodeVirtualizer.updateItemSizes(measuredSizes)) {
      this.renderDetail(restoreFocus);
      return;
    }
    const episodeList = this.container.querySelector<HTMLElement>('.series-episodes');
    const scroller = this.container.querySelector<HTMLElement>('.series-detail');
    if (scroller) {
      this.episodeVirtualizer.setLeadingSize(this.episodeListStart(scroller, episodeList));
      this.scrollGuard.syncOffset(
        scroller,
        'vertical',
        this.episodeVirtualizer.scrollOffset,
      );
    }
    if (!restoreFocus) {
      this.nav.clearDetachedFocus();
      return;
    }
    const restore = prevKey
      ? this.container.querySelector<HTMLElement>(`[data-focusable][data-key="${prevKey}"]`)
      : null;
    if (restore) this.nav.focus(restore);
    else if (!this.nav.focusFirst()) this.nav.focus(null);
  }

  protected moveExtraFocus(action: Action): boolean {
    if (this.mode !== 'detail') return false;
    const focused = this.nav.focused;
    // Left/Right walk the season row in order. Left to geometry, the wide
    // button above it wins from the first season and the rest are never reached.
    if ((action === 'left' || action === 'right') && focused?.dataset.season !== undefined) {
      const seasons = Array.prototype.slice.call(
        this.container.querySelectorAll<HTMLElement>('.series-season-btn'),
      ) as HTMLElement[];
      const next = seasons[seasons.indexOf(focused) + (action === 'left' ? -1 : 1)];
      if (next) this.nav.focus(next);
      return true;
    }
    if (action !== 'up' && action !== 'down') return false;
    const rawIndex = focused?.closest<HTMLElement>('[data-episode-index]')?.dataset.episodeIndex;
    if (rawIndex === undefined) return false;
    const episodes = this.currentInfo?.episodesBySeason[this.selectedSeason] ?? [];
    const current = parseInt(rawIndex, 10);
    const next = current + (action === 'up' ? -1 : 1);
    if (next < 0 || next >= episodes.length) return false;
    const list = this.container.querySelector<HTMLElement>('.series-detail');
    this.episodeFocusIndex = next;
    this.episodeVirtualizer.ensureVisible(
      next,
      list?.clientHeight || EPISODE_VIEWPORT_FALLBACK,
    );
    this.renderDetail(false);
    this.nav.focus(
      this.container.querySelector<HTMLElement>(
        `[data-episode-index="${next}"] [data-focusable]`,
      ),
    );
    return true;
  }

  protected handleExtraScroll(target: HTMLElement): boolean {
    if (this.mode !== 'detail' || !target.classList.contains('series-detail')) return false;
    const offset = this.scrollGuard.readUserOffset(target, 'vertical');
    if (offset === null) return true;
    this.episodeVirtualizer.setScrollOffset(offset);
    if (this.episodeScrollFrame === null) {
      this.episodeScrollFrame = requestAnimationFrame(() => {
        this.episodeScrollFrame = null;
        if (this.mode === 'detail') this.renderDetail(false);
      });
    }
    return true;
  }

  // Where the episode list starts inside the scrolling detail page, i.e. the
  // header the virtualizer has to skip before item 0. Both share an
  // offsetParent (the page is statically positioned), so the difference is the
  // in-content distance and stays correct while the page is scrolled.
  private episodeListStart(
    scroller: HTMLElement | null,
    list: HTMLElement | null,
  ): number {
    if (!scroller || !list) return 0;
    const top = list.offsetParent === scroller
      ? list.offsetTop
      : list.offsetTop - scroller.offsetTop;
    return Math.max(0, top);
  }
}
