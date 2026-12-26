import type {
  Channel,
  ChannelOverride,
  EpgChannel,
  EpgSource,
  ParsedEpg,
  Programme,
} from '../types';
import { fetchAndParseXMLTV } from '../parsers/xmltv-loader';
import {
  MAX_PAST_DAYS,
  dedupeProgrammes,
  epgPastCutoff,
  pastDaysIdKey,
  pastDaysNameKey,
  truncateDescription,
} from '../parsers/xmltv-parser';
import { createLogger } from '../utils/logger';
import { appNow } from '../utils/time';
import { EpgTimeIndex } from '../utils/epg-time-index';
import { CONFIG } from '../config';
import {
  EPG_DESCRIPTION_BUCKETS,
  getCachedEpg,
  getCachedEpgDescriptions,
  setCachedEpg,
} from './idb-cache';
import type { EpgDescriptionBucket } from './idb-cache';
import type { CachedEpgFilter } from './idb-cache';
import { ChannelCustomizationService } from './channel-customization';
import { channelKey } from '../utils/channel';
import { StorageService } from './storage-service';

const log = createLogger('EPG');

interface SourceState {
  data: ParsedEpg;
  timestamp: number;
  needsRefresh: boolean;
  mappingIndex?: PreparedEpgMappingSearchEntry[];
  /** Descriptions still in their cache buckets, saved under this timestamp. */
  pendingDescriptionsAt?: number;
}

/** The playlist channels a source is parsed down to. */
interface SourceFilter {
  ids: Set<string>;
  names: Set<string>;
  /** Catch-up window per channel id/name key; a channel absent keeps only today. */
  pastDays: Map<string, number>;
}

type CacheRestoreResult = 'missing' | 'fresh' | 'stale';

export interface EpgMappingCandidate {
  id: string;
  channelId: string;
  name: string;
  sourceName: string;
}

export interface EpgMappingSearchEntry extends EpgMappingCandidate {
  fields: string[];
  sourceIndex: number;
}

interface PreparedEpgMappingSearchEntry {
  channelId: string;
  name: string;
  fields: string[];
}

function sourceAppliesToChannel(source: EpgSource, channel: Channel): boolean {
  return (source.kind === 'manual' && source.playlistIds.length === 0)
    || source.playlistIds.some((id) => channel.playlistIds.includes(id));
}

class EpgServiceImpl {
  channels: Record<string, EpgChannel> = {};
  programmes: Record<string, Programme[]> = {};
  /** Offset of the first loaded feed that declares one. Display remains global. */
  tzOffsetMinutes: number | null = null;
  loaded = false;
  private sources: EpgSource[] = [];
  private states = new Map<string, SourceState>();
  private channelIdsByName = new Map<string, Map<string, string[]>>();
  private timeIndexes = new Map<string, { source: Programme[]; index: EpgTimeIndex }>();
  private sourceOffsets = new Map<string, number>();
  private derivedOffsets = new Map<string, { id: string; baseId: string; minutes: number }>();
  private mappedChannelIds: string[] = [];
  private playlistChannels: Channel[] | null = null;
  /** The per-source filter the last completed load was built from. */
  private appliedFilters = new Map<string, SourceFilter | null>();
  private pendingWork: Promise<unknown> | null = null;
  private revision = 0;
  private mappingRevisionValue = 0;

  /** Called once cached descriptions have been loaded into the guide. */
  onDescriptionsLoaded: (() => void) | null = null;
  private descriptionLoad: Promise<void> | null = null;
  private descriptionsRevisionValue = 0;

  /** Bumps when descriptions arrive after the guide itself (row heights change). */
  get descriptionsRevision(): number {
    return this.descriptionsRevisionValue;
  }

  get mappingRevision(): number {
    return this.mappingRevisionValue;
  }

  getNextRefreshDelayMs(intervalMs: number): number {
    let nextDueAt = Number.POSITIVE_INFINITY;
    for (const source of this.sources) {
      const state = this.states.get(source.url);
      if (!state || state.needsRefresh) return 0;
      nextDueAt = Math.min(nextDueAt, state.timestamp + intervalMs);
    }
    return nextDueAt === Number.POSITIVE_INFINITY
      ? intervalMs
      : Math.max(0, nextDueAt - Date.now());
  }

  /**
   * Clear all in-memory state. Called when the user removes every configured
   * playlist so stale programme data does not survive a reload.
   */
  reset(): void {
    this.revision++;
    this.channels = {};
    this.programmes = {};
    this.tzOffsetMinutes = null;
    this.loaded = false;
    this.mappingRevisionValue++;
    this.sources = [];
    this.states.clear();
    this.channelIdsByName.clear();
    this.timeIndexes.clear();
    this.sourceOffsets.clear();
    this.derivedOffsets.clear();
    this.mappedChannelIds = [];
    this.playlistChannels = null;
    this.appliedFilters.clear();
  }

  load(
    sources: EpgSource[],
    channels?: Channel[],
    onDataPublished?: () => void,
  ): Promise<void> {
    return this.enqueue(() => this.runLoad(sources, channels, onDataPublished));
  }

  restoreCached(sources: EpgSource[], channels?: Channel[]): Promise<void> {
    return this.enqueue(() => this.runRestoreCached(sources, channels));
  }

  private async runRestoreCached(
    sources: EpgSource[],
    channels?: Channel[],
  ): Promise<void> {
    this.playlistChannels = channels ?? null;
    this.setSources(sources);
    this.mappedChannelIds = this.collectMappedChannelIds();
    this.appliedFilters = new Map(this.sources.map((source) =>
      [source.url, this.filterFor(source)] as const));
    const revision = ++this.revision;
    const restored = await Promise.all(this.sources.map(async (source) => {
      try {
        return {
          source,
          result: await this.restoreCachedSource(source, revision),
        };
      } catch (err) {
        log.warn('Cache read failed:', source.url, err);
        return { source, result: 'missing' as const };
      }
    }));
    if (revision !== this.revision) return;
    for (const { source, result } of restored) {
      if (result !== 'missing') continue;
      this.states.delete(source.url);
      this.channelIdsByName.delete(source.url);
    }
    this.publish(revision);
  }

  /**
   * One XMLTV parse at a time. Two concurrent parses hold two full sets of
   * retained programmes, which is the allocation the retention ceiling exists
   * to bound, and `refresh()` reaches the same parser as `load()` — so both
   * queue here. Each body re-reads its own preconditions when it finally
   * runs, so work the entry ahead of it already did is skipped, not repeated.
   */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.pendingWork;
    const task = (async () => {
      if (previous) await previous.catch(() => undefined);
      return run();
    })();
    this.pendingWork = task;
    return (async () => {
      try {
        return await task;
      } finally {
        if (this.pendingWork === task) this.pendingWork = null;
      }
    })();
  }

  private async runLoad(
    sources: EpgSource[],
    channels?: Channel[],
    onDataPublished?: () => void,
  ): Promise<void> {
    const previousSources = this.sources;
    this.playlistChannels = channels ?? null;
    this.setSources(sources);
    this.mappedChannelIds = this.collectMappedChannelIds();
    const filters = new Map(this.sources.map((source) =>
      [source.url, this.filterFor(source)] as const));
    // Entering and leaving channel edit mode rebuilds the channel array to
    // reveal hidden entries, without changing which channels are eligible
    // or what they map to. Reloading on that would re-read the whole cached
    // guide, or start a second parse, for an identical filter.
    if (this.loaded
      && sameSourceList(previousSources, this.sources)
      && sameFilters(this.appliedFilters, filters)) {
      return;
    }
    const previousFilters = this.appliedFilters;
    this.appliedFilters = filters;
    const revision = ++this.revision;
    await Promise.all(this.sources.map((source) =>
      this.loadSource(source, revision, onDataPublished, previousFilters.get(source.url))));
    if (revision !== this.revision) return;
    this.publish(revision);
  }

  refresh(onDataPublished?: () => void, force = false): Promise<boolean> {
    return this.enqueue(() => this.runRefresh(onDataPublished, force));
  }

  private async runRefresh(
    onDataPublished?: () => void,
    force = false,
  ): Promise<boolean> {
    const refreshIntervalMs = StorageService.getEpgRefreshIntervalMs();
    const sourcesToRefresh = this.sources.filter((source) => {
      const state = this.states.get(source.url);
      return force || !state || state.needsRefresh
        || (refreshIntervalMs !== null
          && Date.now() - state.timestamp >= refreshIntervalMs);
    });
    if (!sourcesToRefresh.length) return true;

    const revision = ++this.revision;
    this.mappedChannelIds = this.collectMappedChannelIds();
    const refreshed = await Promise.all(sourcesToRefresh.map(source =>
      this.fetchSource(source, this.filterFor(source), revision, onDataPublished)));
    if (revision !== this.revision) return false;
    this.rebuildIndexes();
    this.loaded = this.sources.length > 0;
    this.mappingRevisionValue++;
    return refreshed.every(Boolean);
  }

  getNowPlaying(channelId: string): Programme | null {
    return this.getTimeIndex(channelId)?.currentAt(appNow()) ?? null;
  }

  getUpcoming(channelId: string, count = 5): Programme[] {
    return this.getTimeIndex(channelId)?.upcomingAfter(appNow(), count) ?? [];
  }

  getProgrammesStartingInRange(channelId: string, from: number, to: number): Programme[] {
    return this.getTimeIndex(channelId)?.startingInRange(from, to) ?? [];
  }

  getProgrammesIntersectingRange(channelId: string, from: number, to: number): Programme[] {
    return this.getTimeIndex(channelId)?.intersectingRange(from, to) ?? [];
  }

  getProgrammeAtStart(channelId: string, timestamp: number): Programme | null {
    return this.getTimeIndex(channelId)?.atStart(timestamp) ?? null;
  }

  getSourceName(url: string): string | null {
    return this.states.get(url)?.data.sourceName?.trim() || null;
  }

  getSourceUrl(channel: Channel): string | null {
    const channelId = this.findChannelId(channel);
    if (!channelId) return null;
    const separator = channelId.indexOf('::');
    if (separator < 0) return null;
    try {
      return decodeURIComponent(channelId.slice(0, separator));
    } catch {
      return null;
    }
  }

  findChannelId(channel: Channel): string | null {
    const override = ChannelCustomizationService.overrideFor(channelKey(channel));
    const baseId = this.findBaseChannelId(channel, override);
    return baseId ? this.applyChannelOffset(channel, baseId, override) : null;
  }

  getSourceOffsetMinutes(channel: Channel): number {
    const override = ChannelCustomizationService.overrideFor(channelKey(channel));
    const baseId = this.findBaseChannelId(channel, override);
    return baseId ? this.sourceOffsets.get(baseId) ?? 0 : 0;
  }

  private findBaseChannelId(channel: Channel, override: ChannelOverride | null): string | null {
    if (!this.sources.length) return this.findLegacyChannelId(channel);
    if (override?.epgChannelId && this.channels[override.epgChannelId]) {
      const mapped = this.splitChannelKey(override.epgChannelId);
      const source = mapped && this.sources.find(item => item.url === mapped.url);
      if (source && sourceAppliesToChannel(source, channel)) return override.epgChannelId;
    }
    const candidates = this.sources.filter(source => sourceAppliesToChannel(source, channel));

    for (const source of candidates) {
      if (!channel.id) continue;
      const key = this.channelKey(source.url, channel.id);
      if (this.programmes[key]?.length) return key;
    }

    const name = channel.name.toLowerCase();
    const sourceName = (channel.sourceName ?? '').toLowerCase();
    if (!name && !sourceName) return null;
    for (const source of candidates) {
      const state = this.states.get(source.url);
      if (!state) continue;
      const index = this.channelIdsByName.get(source.url);
      const ids = [
        ...(index?.get(name) ?? []),
        ...(sourceName && sourceName !== name ? index?.get(sourceName) ?? [] : []),
      ];
      for (const id of ids) {
        const key = this.channelKey(source.url, id);
        if (this.programmes[key]?.length) return key;
      }
    }
    return null;
  }

  private applyChannelOffset(
    channel: Channel,
    baseId: string,
    override: ChannelOverride | null,
  ): string {
    const key = channelKey(channel);
    const previous = this.derivedOffsets.get(key);
    const deltaMinutes = override?.epgOffsetDeltaMinutes;
    const sourceMinutes = this.sourceOffsets.get(baseId) ?? 0;
    if (deltaMinutes === undefined || deltaMinutes === 0) {
      this.removeDerivedOffset(key, previous);
      return baseId;
    }
    const minutes = sourceMinutes + deltaMinutes;
    if (previous?.baseId === baseId && previous.minutes === minutes) return previous.id;
    this.removeDerivedOffset(key, previous);
    const source = this.programmes[baseId];
    if (!source) return baseId;
    const id = `${baseId}::channel:${encodeURIComponent(key)}`;
    const deltaMs = deltaMinutes * 60_000;
    const shifted = source.map(programme => ({
      ...programme,
      start: new Date(programme.start.getTime() + deltaMs),
      stop: new Date(programme.stop.getTime() + deltaMs),
    }));
    this.channels[id] = this.channels[baseId];
    this.programmes[id] = shifted;
    this.timeIndexes.set(id, { source: shifted, index: new EpgTimeIndex(shifted) });
    this.derivedOffsets.set(key, { id, baseId, minutes });
    return id;
  }

  private removeDerivedOffset(
    key: string,
    derived: { id: string } | undefined,
  ): void {
    if (!derived) return;
    delete this.channels[derived.id];
    delete this.programmes[derived.id];
    this.timeIndexes.delete(derived.id);
    this.derivedOffsets.delete(key);
  }

  getMappingSearchEntries(channel: Channel): EpgMappingSearchEntry[] {
    const entries: EpgMappingSearchEntry[] = [];
    const sources = this.sources.filter(source => sourceAppliesToChannel(source, channel));
    for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex++) {
      const source = sources[sourceIndex];
      const state = this.states.get(source.url);
      if (!state) continue;
      const data = state.data;
      if (!state.mappingIndex) {
        state.mappingIndex = [];
        for (const id in data.channels) {
          const epgChannel = data.channels[id];
          state.mappingIndex.push({
            channelId: id,
            name: epgChannel.name,
            fields: [id, epgChannel.name, ...(epgChannel.aliases ?? [])]
              .map(value => value.toLowerCase()),
          });
        }
      }
      for (const entry of state.mappingIndex) {
        const candidateId = this.channelKey(source.url, entry.channelId);
        entries.push({
          id: candidateId,
          channelId: entry.channelId,
          name: entry.name,
          sourceName: data.sourceName?.trim() || `EPG ${String(sourceIndex + 1)}`,
          fields: entry.fields,
          sourceIndex,
        });
      }
    }
    return entries;
  }

  getLocalMappingCandidates(
    channel: Channel,
    query: string,
    limit?: number,
  ): EpgMappingCandidate[] {
    const normalized = query.trim().toLowerCase();
    const current = ChannelCustomizationService.overrideFor(channelKey(channel))?.epgChannelId;
    const candidates: Array<EpgMappingCandidate & { score: number }> = [];
    for (const entry of this.getMappingSearchEntries(channel)) {
        const selected = entry.id === current;
        let exact = false;
        let prefix = false;
        let position = -1;
        if (normalized) {
          for (const field of entry.fields) {
            const next = field.indexOf(normalized);
            if (next < 0) continue;
            if (position < 0 || next < position) position = next;
            if (next === 0) prefix = true;
            if (field === normalized) exact = true;
          }
          if (position < 0 && !selected) continue;
        }
        candidates.push({
          id: entry.id,
          channelId: entry.channelId,
          name: entry.name,
          sourceName: entry.sourceName,
          score: selected
            ? -1
            : normalized
            ? (exact ? 0 : prefix ? 100 : 200) + Math.max(0, position)
              + entry.sourceIndex * 1000
            : entry.sourceIndex * 1000,
        });
    }
    const sorted = candidates
      .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)
        || a.channelId.localeCompare(b.channelId));
    const visible = limit === undefined ? sorted : sorted.slice(0, Math.max(0, limit));
    return visible.map(candidate => ({
        id: candidate.id,
        channelId: candidate.channelId,
        name: candidate.name,
        sourceName: candidate.sourceName,
      }));
  }

  private setSources(sources: EpgSource[]): void {
    const merged: EpgSource[] = [];
    for (const source of sources) {
      if (!source.url) continue;
      const existing = merged.find((item) => item.url === source.url);
      if (existing) {
        const globalManual =
          (existing.kind === 'manual' && existing.playlistIds.length === 0)
          || (source.kind === 'manual' && source.playlistIds.length === 0);
        if (globalManual) {
          existing.playlistIds = [];
        } else {
          for (const id of source.playlistIds) {
            if (!existing.playlistIds.includes(id)) existing.playlistIds.push(id);
          }
        }
        if (source.kind === 'manual') existing.kind = 'manual';
        if (source.offsetMinutes !== undefined) existing.offsetMinutes = source.offsetMinutes;
      } else {
        merged.push({ ...source, playlistIds: source.playlistIds.slice() });
      }
    }
    this.sources = merged;
    const active = new Set(merged.map((source) => source.url));
    for (const url of this.states.keys()) {
      if (!active.has(url)) {
        this.states.delete(url);
        this.channelIdsByName.delete(url);
      }
    }
  }

  private async loadSource(
    source: EpgSource,
    revision: number,
    onDataPublished?: () => void,
    previousFilter?: SourceFilter | null,
  ): Promise<void> {
    if (this.narrowInMemory(source, previousFilter)) return;
    let cached: CacheRestoreResult = 'missing';
    try {
      cached = await this.restoreCachedSource(source, revision);
    } catch (err) {
      log.warn('Cache read failed:', source.url, err);
    }
    if (cached === 'fresh') return;
    if (cached === 'stale') this.publish(revision, onDataPublished);
    const filter = this.filterFor(source);
    await this.fetchSource(source, filter, revision, onDataPublished);
  }

  /**
   * A channel edit or playlist refresh that only narrows the filter is served
   * from the guide already in memory: re-reading (and rewriting) the whole
   * cached record would freeze the screen for a change that needs no new data.
   * The cache keeps its wider filter, which still covers the new one.
   */
  private narrowInMemory(source: EpgSource, previousFilter: SourceFilter | null | undefined): boolean {
    const state = this.states.get(source.url);
    if (!state || state.needsRefresh || previousFilter === undefined) return false;
    const filter = this.filterFor(source);
    if (!filter || isEmptyFilter(filter) || !covers(serializeFilter(previousFilter), filter)) {
      return false;
    }
    const narrowed = filterParsedEpg(state.data, filter);
    if (narrowed.data !== state.data) this.setState(source.url, { ...state, data: narrowed.data });
    return true;
  }

  private async restoreCachedSource(
    source: EpgSource,
    revision: number,
  ): Promise<CacheRestoreResult> {
    if (revision !== this.revision) return 'missing';
    const filter = this.filterFor(source);
    if (filter && isEmptyFilter(filter)) {
      this.states.delete(source.url);
      this.channelIdsByName.delete(source.url);
      return 'missing';
    }
    const cached = await getCachedEpg(source.url);
    if (revision !== this.revision || !cached) return 'missing';
    const age = Date.now() - cached.timestamp;
    const refreshIntervalMs = StorageService.getEpgRefreshIntervalMs();
    const hasTzField = 'tzOffsetMinutes' in cached.data;
    const hasChannelCatalog = !cached.filter
      || cached.data.channelCatalogComplete === true;
    const covered = covers(cached.filter, filter);
    const filtered = filterParsedEpg(cached.data, filter);
    this.setState(source.url, {
      data: filtered.data,
      timestamp: cached.timestamp,
      needsRefresh: !hasTzField || !hasChannelCatalog || !covered,
      ...(cached.descriptionsAt !== undefined
        ? { pendingDescriptionsAt: cached.descriptionsAt }
        : {}),
    });
    const fresh = (refreshIntervalMs === null || age < refreshIntervalMs)
      && hasTzField
      && hasChannelCatalog
      && covered;
    if (fresh && (filtered.changed || !filtersEqual(cached.filter, filter))) {
      await setCachedEpg(
        source.url,
        filtered.data,
        serializeFilter(filter),
        cached.timestamp,
        refreshIntervalMs,
        // Not loaded yet: the buckets saved with the record stay its descriptions.
        cached.descriptionsAt,
      );
    }
    if (fresh) {
      log.info('Loaded cache:', source.url, '|', Object.keys(filtered.data.programmes).length,
        'channels with programmes, age', Math.round(age / 60000), 'min');
    }
    return fresh ? 'fresh' : 'stale';
  }

  /**
   * Fills in descriptions a cached guide was served without, one small bucket
   * at a time, so no single read holds the screen. Each step re-checks the
   * source: a fresh download or a reset in the meantime ends it.
   */
  private loadPendingDescriptions(): void {
    if (this.descriptionLoad) return;
    let pending = false;
    for (const state of this.states.values()) {
      if (state.pendingDescriptionsAt !== undefined) pending = true;
    }
    if (!pending) return;
    this.descriptionLoad = this.runDescriptionLoad()
      .catch((err: unknown) => log.warn('Loading cached descriptions failed:', err))
      .then(() => {
        this.descriptionLoad = null;
        this.loadPendingDescriptions();
      });
  }

  private async runDescriptionLoad(): Promise<void> {
    await wait(CONFIG.EPG.DESCRIPTION_LOAD_DELAY_MS);
    let applied = false;
    for (const url of Array.from(this.states.keys())) {
      const descriptionsAt = this.states.get(url)?.pendingDescriptionsAt;
      if (descriptionsAt === undefined) continue;
      for (let bucket = 0; bucket < EPG_DESCRIPTION_BUCKETS; bucket++) {
        const descriptions = await getCachedEpgDescriptions(url, bucket, descriptionsAt);
        const state = this.states.get(url);
        if (state?.pendingDescriptionsAt !== descriptionsAt) break;
        if (descriptions && this.applyDescriptions(url, state.data, descriptions)) applied = true;
        await wait(CONFIG.EPG.DESCRIPTION_LOAD_STEP_MS);
      }
      const state = this.states.get(url);
      if (state?.pendingDescriptionsAt === descriptionsAt) delete state.pendingDescriptionsAt;
    }
    if (!applied) return;
    this.descriptionsRevisionValue++;
    this.onDescriptionsLoaded?.();
  }

  private applyDescriptions(
    url: string,
    data: ParsedEpg,
    bucket: EpgDescriptionBucket,
  ): boolean {
    let applied = false;
    for (const id in bucket) {
      const list = data.programmes[id];
      if (!list) continue;
      const [starts, texts] = bucket[id];
      const byStart = new Map<number, string>();
      for (let i = 0; i < starts.length; i++) byStart.set(starts[i], texts[i]);
      for (const programme of list) {
        if (programme.description) continue;
        const text = byStart.get(programme.start.getTime());
        if (text) {
          programme.description = text;
          applied = true;
        }
      }
      this.copyDescriptionsToShifted(this.channelKey(url, id), list);
    }
    return applied;
  }

  /** Offset copies were cloned before the descriptions arrived; same order, same length. */
  private copyDescriptionsToShifted(key: string, list: Programme[]): void {
    const copies = [this.programmes[key]];
    for (const derived of this.derivedOffsets.values()) {
      if (derived.baseId === key) copies.push(this.programmes[derived.id]);
    }
    for (const copy of copies) {
      if (!copy || copy === list || copy.length !== list.length) continue;
      for (let i = 0; i < copy.length; i++) {
        if (!copy[i].description) copy[i].description = list[i].description;
      }
    }
  }

  private publish(revision: number, onPublished?: () => void): void {
    if (revision !== this.revision) return;
    this.rebuildIndexes();
    this.loaded = this.sources.length > 0;
    this.mappingRevisionValue++;
    onPublished?.();
    this.loadPendingDescriptions();
  }

  private async fetchSource(
    source: EpgSource,
    filter = this.filterFor(source),
    revision = this.revision,
    onDataPublished?: () => void,
  ): Promise<boolean> {
    if (revision !== this.revision) return false;
    if (filter && isEmptyFilter(filter)) {
      this.states.delete(source.url);
      this.channelIdsByName.delete(source.url);
      return true;
    }
    const done = log.time(`fetch '${source.url}'`);
    try {
      const { data: result, stats } = await fetchAndParseXMLTV(source.url, 120000, filter
        ? {
            channelIds: filter.ids,
            channelNames: filter.names,
            pastDays: filter.pastDays,
            retainChannelCatalog: true,
            maxProgrammes: CONFIG.EPG.MAX_RETAINED_PROGRAMMES,
          }
        : { maxProgrammes: CONFIG.EPG.MAX_RETAINED_PROGRAMMES });
      if (revision !== this.revision) {
        done();
        return false;
      }
      const programmeCount = stats.programmesKept;
      // An empty parse is usually a transient upstream response; neither cache
      // it nor let it replace programmes already loaded for this source.
      if (programmeCount === 0 && this.hasProgrammes(source.url)) {
        log.warn('EPG has 0 programmes — keeping the previous data:', source.url);
        done();
        return false;
      }
      // A truncated parse is usable for this session, but it is not the
      // guide the filter asked for — so it must not settle as the answer.
      const truncated = stats.droppedBudget > 0;
      this.setState(source.url, {
        data: result,
        timestamp: Date.now(),
        needsRefresh: truncated,
      });
      if (onDataPublished) this.publish(revision, onDataPublished);
      log.info('Loaded', source.url, '|', Object.keys(result.channels).length, 'channels,',
        programmeCount, 'programmes', filter ? `(of ${String(stats.programmesSeen)} seen)` : '');
      if (truncated) {
        // Caching it under the full filter would make `covers()` report the
        // gap as covered on the next boot, turning it permanent and silent.
        log.warn(
          'EPG hit its retention ceiling; partial guide, not cached',
          'event=epg.budget.exhausted',
          `kept=${String(programmeCount)}`,
          `dropped=${String(stats.droppedBudget)}`,
          'hint=hide the channels you do not watch',
        );
      } else if (programmeCount > 0) {
        await setCachedEpg(
          source.url,
          result,
          serializeFilter(filter),
          Date.now(),
          StorageService.getEpgRefreshIntervalMs(),
        );
      } else {
        log.warn('EPG has 0 programmes — not caching:', source.url);
      }
      done();
      return !truncated;
    } catch (err) {
      log.error('Failed to load EPG:', source.url, err);
      done();
      return false;
    }
  }

  private hasProgrammes(url: string): boolean {
    const data = this.states.get(url)?.data;
    if (!data) return false;
    for (const id in data.programmes) {
      if (data.programmes[id].length) return true;
    }
    return false;
  }

  private setState(url: string, state: SourceState): void {
    this.states.set(url, state);
    const index = new Map<string, string[]>();
    for (const id in state.data.channels) {
      const channel = state.data.channels[id];
      const names = [channel.name, ...(channel.aliases ?? [])];
      for (const value of names) {
        const normalized = value.toLowerCase();
        const ids = index.get(normalized);
        if (ids) {
          if (!ids.includes(id)) ids.push(id);
        } else {
          index.set(normalized, [id]);
        }
      }
    }
    this.channelIdsByName.set(url, index);
  }

  /**
   * The EPG ids the saved mappings point at, derived from the eligible
   * channels — a hidden channel must not pull its programmes back into the
   * filter through a mapping. Without a channel list nothing is filtered
   * anyway, so every saved mapping stands.
   */
  private collectMappedChannelIds(): string[] {
    const mapped = ChannelCustomizationService.epgChannelIds();
    // Nothing mapped is the common case, and it costs one sparse walk; only
    // a playlist that actually carries mappings pays for the key set.
    if (this.playlistChannels === null || !mapped.length) return mapped;
    const eligibleMappings = new Set<string>();
    for (const source of this.sources) {
      const eligibleChannels = new Set<string>();
      for (const channel of this.playlistChannels) {
        if (sourceAppliesToChannel(source, channel)) {
          eligibleChannels.add(channelKey(channel));
        }
      }
      for (const id of ChannelCustomizationService.epgChannelIdsFor(eligibleChannels)) {
        if (this.splitChannelKey(id)?.url === source.url) eligibleMappings.add(id);
      }
    }
    return [...eligibleMappings];
  }

  /**
   * Restrict parsing to the channels this source actually serves. Both the
   * tvg-id and the source-side name are allowed, so a feed the playlist matches
   * by name only still resolves in `findChannelId`.
   */
  private filterFor(source: EpgSource): SourceFilter | null {
    if (this.playlistChannels === null) return null;
    const ids = new Set<string>();
    const names = new Set<string>();
    const pastDays = new Map<string, number>();
    const keepPast = (key: string, days: number): void => {
      if (days > (pastDays.get(key) ?? 0)) pastDays.set(key, days);
    };
    for (const override of this.mappedChannelIds) {
      const mapped = this.splitChannelKey(override);
      if (mapped?.url === source.url) ids.add(mapped.id);
    }
    for (const channel of this.playlistChannels) {
      // Past programmes only serve catch-up, so only its window is kept.
      const days = channelPastDays(channel);
      if (days > 0) {
        const mapped = this.splitChannelKey(
          ChannelCustomizationService.overrideFor(channelKey(channel))?.epgChannelId ?? '');
        if (mapped?.url === source.url) keepPast(pastDaysIdKey(mapped.id), days);
      }
      if (!sourceAppliesToChannel(source, channel)) continue;
      if (channel.id) ids.add(channel.id);
      // A rename keeps the source name, and findChannelId matches either one.
      if (channel.name) names.add(channel.name.toLowerCase());
      if (channel.sourceName) names.add(channel.sourceName.toLowerCase());
      if (days > 0) {
        if (channel.id) keepPast(pastDaysIdKey(channel.id), days);
        if (channel.name) keepPast(pastDaysNameKey(channel.name), days);
        if (channel.sourceName) keepPast(pastDaysNameKey(channel.sourceName), days);
      }
    }
    return { ids, names, pastDays };
  }

  private rebuildIndexes(): void {
    this.channels = {};
    this.programmes = {};
    this.timeIndexes.clear();
    this.sourceOffsets.clear();
    this.derivedOffsets.clear();
    this.tzOffsetMinutes = null;
    for (const source of this.sources) {
      const data = this.states.get(source.url)?.data;
      if (!data) continue;
      if (this.tzOffsetMinutes === null && data.tzOffsetMinutes != null) {
        this.tzOffsetMinutes = data.tzOffsetMinutes;
      }
      for (const id in data.channels) {
        this.channels[this.channelKey(source.url, id)] = data.channels[id];
      }
      for (const id in data.programmes) {
        const key = this.channelKey(source.url, id);
        const offsetMinutes = source.offsetMinutes ?? 0;
        const offsetMs = offsetMinutes * 60_000;
        const shiftedPrograms = offsetMs === 0
          ? data.programmes[id]
          : data.programmes[id].map(program => ({
              ...program,
              start: new Date(program.start.getTime() + offsetMs),
              stop: new Date(program.stop.getTime() + offsetMs),
            }));
        // Caches written before the parser deduped still hold the repeats.
        const programs = dedupeProgrammes(shiftedPrograms);
        this.programmes[key] = programs;
        this.sourceOffsets.set(key, offsetMinutes);
        this.timeIndexes.set(key, {
          source: programs,
          index: new EpgTimeIndex(programs),
        });
      }
    }
    const staleMappings = this.mappedChannelIds
      .filter(id => !this.channels[id]).length;
    if (staleMappings) {
      log.warn(
        'Saved EPG mappings no longer match loaded guide channels',
        'event=epg.mapping.stale',
        `count=${String(staleMappings)}`,
      );
    }
  }

  private getTimeIndex(channelId: string): EpgTimeIndex | null {
    const programmes = this.programmes[channelId];
    if (!programmes) return null;
    const cached = this.timeIndexes.get(channelId);
    if (cached?.source === programmes) return cached.index;
    const index = new EpgTimeIndex(programmes);
    this.timeIndexes.set(channelId, { source: programmes, index });
    return index;
  }

  private channelKey(url: string, id: string): string {
    return `${encodeURIComponent(url)}::${id}`;
  }

  private splitChannelKey(key: string): { url: string; id: string } | null {
    const separator = key.indexOf('::');
    if (separator < 0) return null;
    try {
      return {
        url: decodeURIComponent(key.slice(0, separator)),
        id: key.slice(separator + 2),
      };
    } catch {
      return null;
    }
  }

  private findLegacyChannelId(channel: Channel): string | null {
    if (channel.id && this.programmes[channel.id]) return channel.id;
    if (!channel.name) return null;
    const name = channel.name.toLowerCase();
    for (const id in this.channels) {
      if (matchesChannelName(this.channels[id], name, '')) return id;
    }
    return null;
  }
}

export const EpgService = new EpgServiceImpl();

function matchesChannelName(channel: EpgChannel, name: string, sourceName: string): boolean {
  const primary = channel.name.toLowerCase();
  if (primary === name || primary === sourceName) return true;
  return channel.aliases?.some((alias) => {
    const normalized = alias.toLowerCase();
    return normalized === name || normalized === sourceName;
  }) ?? false;
}

/**
 * Whether a cached parse still serves `wanted`. An unfiltered cache is a
 * superset of every filter, and a shrinking playlist stays covered, so only a
 * playlist that gained channels forces a refetch.
 */
function covers(cached: CachedEpgFilter | null | undefined, wanted: SourceFilter | null): boolean {
  if (!cached) return true;
  if (!wanted) return false;
  const ids = new Set(cached.ids);
  const names = new Set(cached.names);
  for (const id of wanted.ids) if (!ids.has(id)) return false;
  for (const name of wanted.names) if (!names.has(name)) return false;
  // A cache without the field kept MAX_PAST_DAYS for every channel.
  if (!cached.pastDays) return true;
  const kept = new Map(cached.pastDays);
  for (const [key, days] of wanted.pastDays) if ((kept.get(key) ?? 0) < days) return false;
  return true;
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function sameSourceList(current: EpgSource[], next: EpgSource[]): boolean {
  if (current.length !== next.length) return false;
  for (let i = 0; i < current.length; i++) {
    if (current[i].url !== next[i].url) return false;
    if (current[i].kind !== next[i].kind) return false;
    if ((current[i].offsetMinutes ?? 0) !== (next[i].offsetMinutes ?? 0)) return false;
  }
  return true;
}

function sameFilters(
  current: ReadonlyMap<string, SourceFilter | null>,
  next: ReadonlyMap<string, SourceFilter | null>,
): boolean {
  if (current.size !== next.size) return false;
  for (const [url, filter] of next) {
    if (!current.has(url)) return false;
    if (!sameFilter(current.get(url) ?? null, filter)) return false;
  }
  return true;
}

function sameFilter(current: SourceFilter | null, next: SourceFilter | null): boolean {
  if (!current || !next) return current === next;
  return sameSet(current.ids, next.ids) && sameSet(current.names, next.names)
    && sameDays(current.pastDays, next.pastDays);
}

function sameDays(current: ReadonlyMap<string, number>, next: ReadonlyMap<string, number>): boolean {
  if (current.size !== next.size) return false;
  for (const [key, days] of next) if (current.get(key) !== days) return false;
  return true;
}

function channelPastDays(channel: Channel): number {
  if (!channel.catchupSource) return 0;
  return channel.catchupDays > 0 ? Math.min(channel.catchupDays, MAX_PAST_DAYS) : MAX_PAST_DAYS;
}

function sameSet(current: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  if (current.size !== next.size) return false;
  for (const value of next) if (!current.has(value)) return false;
  return true;
}

function isEmptyFilter(filter: SourceFilter): boolean {
  return filter.ids.size === 0 && filter.names.size === 0;
}

function serializeFilter(filter: SourceFilter | null): CachedEpgFilter | null {
  return filter && {
    ids: [...filter.ids],
    names: [...filter.names],
    pastDays: [...filter.pastDays],
  };
}

function filtersEqual(
  cached: CachedEpgFilter | null | undefined,
  wanted: SourceFilter | null,
): boolean {
  if (!cached || !wanted) return !cached && !wanted;
  if (cached.ids.length !== wanted.ids.size || cached.names.length !== wanted.names.size) {
    return false;
  }
  return cached.ids.every((id) => wanted.ids.has(id))
    && cached.names.every((name) => wanted.names.has(name))
    && !!cached.pastDays && sameDays(new Map(cached.pastDays), wanted.pastDays);
}

function filterParsedEpg(
  data: ParsedEpg,
  filter: SourceFilter | null,
): { data: ParsedEpg; changed: boolean } {
  // `changed`: the saved record no longer matches (worth a rewrite); `data` can
  // still be a new object when shows merely aired since it was saved.
  if (!filter) return { data, changed: false };
  const accepted = new Set(filter.ids);
  for (const id in data.channels) {
    const channel = data.channels[id];
    if (matchesAnyChannelName(channel, filter.names)) accepted.add(id);
  }

  const channels = data.channels;
  const programmes: Record<string, Programme[]> = {};
  let changed = false;
  let trimmedAny = false;
  const now = appNow();
  const todayCutoff = epgPastCutoff(now, 0);
  for (const id in data.programmes) {
    if (!accepted.has(id)) {
      changed = true;
      continue;
    }
    const days = pastDaysFor(id, data.channels[id], filter.pastDays);
    const trimmed = trimProgrammes(
      data.programmes[id],
      days > 0 ? epgPastCutoff(now, days) : todayCutoff,
    );
    // Days that rolled out of the window since the save are dropped in memory
    // only: a rewrite on every boot would cost more than the bytes it saves.
    if (trimmed.truncated) changed = true;
    if (trimmed.list !== data.programmes[id]) trimmedAny = true;
    if (trimmed.list.length) programmes[id] = trimmed.list;
  }
  return {
    data: changed || trimmedAny ? {
      channels,
      programmes,
      channelCatalogComplete: data.channelCatalogComplete,
      sourceName: data.sourceName,
      tzOffsetMinutes: data.tzOffsetMinutes,
    } : data,
    changed,
  };
}

function pastDaysFor(
  id: string,
  channel: EpgChannel | undefined,
  pastDays: ReadonlyMap<string, number>,
): number {
  let days = pastDays.get(pastDaysIdKey(id)) ?? 0;
  if (channel) {
    for (const name of [channel.name, ...(channel.aliases ?? [])]) {
      days = Math.max(days, pastDays.get(pastDaysNameKey(name)) ?? 0);
    }
  }
  return days;
}

/**
 * Drops what ended before `cutoff` and caps descriptions (a cache saved before
 * the cap); the same array when nothing changes.
 */
function trimProgrammes(
  list: Programme[],
  cutoff: number,
): { list: Programme[]; truncated: boolean } {
  let dropped = false;
  let truncated = false;
  const kept: Programme[] = [];
  for (const programme of list) {
    if (programme.stop.getTime() < cutoff) {
      dropped = true;
      continue;
    }
    const description = truncateDescription(programme.description);
    if (description !== programme.description) {
      truncated = true;
      kept.push({ ...programme, description });
    } else {
      kept.push(programme);
    }
  }
  return { list: dropped || truncated ? kept : list, truncated };
}

function matchesAnyChannelName(channel: EpgChannel, names: ReadonlySet<string>): boolean {
  if (names.has(channel.name.toLowerCase())) return true;
  return channel.aliases?.some((alias) => names.has(alias.toLowerCase())) ?? false;
}
