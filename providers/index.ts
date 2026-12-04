import Fastify from 'fastify';
import cors from '@fastify/cors';
import 'dotenv/config';
import { normalizeDownloads, normalizeStreams, normalizeSubtitles, attachedSubtitles, limitStreamsPerQuality } from './internal/normalizer.js';
import { recordFailure, recordSuccess, isHealthy, getHealthRecords, hydrateHealthRecords, healthMonitor } from './internal/health.js';
import type { MediaKind, ProviderCategory, ProviderHealthRecord, ProviderId, ProviderInput, RawDownload, RawStream, RawSubtitle, UniversalResponse } from './internal/types.js';
import { resolveTitle, type ResolvedTitle, type IdSystem } from './internal/resolver.js';
import { readManifestEntries, checkProviderIdsFreshness, type ManifestProviderEntry } from './internal/manifest.js';
import { providerLogger, startProviderLogArchiver, flushProviderLogs } from './internal/logging.js';
import { createSubtitleProxyUrl, serveSubtitleToken } from './internal/subtitleProxy.js';
import { isProviderEligible } from './internal/eligibility.js';
import { filterByLanguage } from './internal/subtitleFilter.js';

const app = Fastify({ logger: false, trustProxy: true });

const env = {
  internalsKey: process.env.INTERNALS_KEY ?? '',
  daratechBase: process.env.DARATECH_API_BASE ?? 'https://apimovie.runflix.name.ng/v1',
  daratechKey: process.env.DARATECH_API_KEY ?? '',
  tmdbKey: process.env.TMDB_API_KEY ?? '',
  adminKey: process.env.ADMIN_KEY ?? '',
  subdlKey: process.env.SUBDL_API_KEY ?? '',
  opensubtitlesKey: process.env.OPENSUBTITLES_API_KEY ?? '',
  jimakuKey: process.env.JIMAKU_API_KEY ?? '',
  // Secret used to seal SubDL archive references into /subtitles/p capability
  // tokens. Falls back to the internals key so one service can issue/serve its
  // own links without extra config.
  subtitleTokenSecret: process.env.SUBTITLE_PROXY_TOKEN_SECRET ?? process.env.INTERNALS_KEY ?? '',
  // Public base URL used to build browser-facing links (e.g. sealed subtitle
  // proxy urls). Derived from the request would trust the incoming Host header,
  // which is attacker-controllable; a configured value is authoritative. Falls
  // back to the Spün media host, and finally to the request origin only when
  // nothing is configured (see publicOrigin()).
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? 'https://media.byspun.xyz',
};

// ─── Config display (plain output, no timestamps/levels) ──────────────────────────
const configChecks = [
  { label: 'TMDB Key', value: env.tmdbKey, required: true },
  { label: 'Internals Key', value: env.internalsKey, required: false },
  { label: 'Admin Key', value: env.adminKey, required: true },
  { label: 'Daratech Key', value: env.daratechKey, required: false },
  { label: 'SubDL Key', value: env.subdlKey, required: false },
  { label: 'OpenSubtitles Key', value: env.opensubtitlesKey, required: false },
  { label: 'Jimaku Key', value: env.jimakuKey, required: false },
  { label: 'Subtitle Token Secret', value: env.subtitleTokenSecret, required: false },
  { label: 'Public Base URL', value: env.publicBaseUrl, required: false },
];

let hasMissingRequired = false;
for (const { label, value, required } of configChecks) {
  const status = value ? '✓' : 'x';
  const suffix = required ? ' (required)' : value ? '' : ' (optional)';
  console.log(`${status} ${label}${suffix}`);
  if (!value && required) hasMissingRequired = true;
}

if (hasMissingRequired) {
  const missing = configChecks.filter(c => c.required && !c.value).map(c => c.label).join(', ');
  console.log(`\nMissing required configuration: ${missing} — service will not start`);
  process.exit(1);
}

console.log('\nLogs:');

function safeProviderError(error: unknown): string {
  return String(error instanceof Error ? error.message : error ?? 'unknown failure')
    .replace(/https?:\/\/[^\s]+/g, '[upstream-url]')
    .slice(0, 240);
}

// ─────────────────────────────────────────────────────────────────────────────
// Manifest-driven provider registry
//
// manifest.json is the single source of truth: which providers exist, which media
// types and capabilities they serve, which ID systems they use for matching, and
// the fallback order for each operation. Provider modules on disk are inert until
// registered here. Conflicts are detected once at startup and never crash the layer.
// ─────────────────────────────────────────────────────────────────────────────

type MediaType = 'movies' | 'series' | 'anime';
type ManifestMediaType = 'movies' | 'series' | 'anime';
type Capability = 'streaming' | 'downloading' | 'subtitle';

const PRIORITY_FIELD: Record<Capability, 'priority_stream' | 'priority_download' | 'priority_subtitles'> = {
  streaming: 'priority_stream',
  downloading: 'priority_download',
  subtitle: 'priority_subtitles',
};

/** Interface for testing a single provider without fallback (used by the health monitor). */
export interface ProviderTester {
  testStream: (name: ProviderId, fixture: { type: 'movies' | 'series' | 'anime'; anilist_id?: number; tmdb_id?: number; title: string; episode?: number }, signal?: AbortSignal) => Promise<{ streams: RawStream[]; subtitles: RawSubtitle[] }>;
  testDownload: (name: ProviderId, fixture: { type: 'movies' | 'series' | 'anime'; tmdb_id?: number; title: string; season?: number; episode?: number }, signal?: AbortSignal) => Promise<{ downloads: RawDownload[]; subtitles: RawSubtitle[] }>;
  testSubtitles: (name: ProviderId, fixture: { type: 'movies' | 'series' | 'anime'; anilist_id?: number; tmdb_id?: number; imdb_id?: string; title: string; season?: number; episode?: number }, signal?: AbortSignal) => Promise<{ subtitles: RawSubtitle[] }>;
}

interface ScheduledProvider {
  name: ProviderId;
  module: string;
  supportedIds: string[];
  priority: number;
}

const VALID_MANIFEST_TYPES: ManifestMediaType[] = ['movies', 'series', 'anime'];
const VALID_CAPABILITIES = ['streaming', 'downloading', 'subtitle'];
const VALID_ID_SYSTEMS = ['tmdb', 'imdb', 'anilist', 'mal'];

function manifestTypeToCategory(value: ManifestMediaType): MediaType {
  if (value === 'movies') return 'movies';
  if (value === 'series') return 'series';
  return 'anime';
}

class ProviderRegistry {
  /** `${mediaType}:${capability}` -> providers in priority order (conflicts already removed). */
  private scheduled = new Map<string, ScheduledProvider[]>();
  private registeredNames = new Set<string>();

  load(): void {
    let entries: ManifestProviderEntry[] = [];
    try {
      entries = readManifestEntries();
    } catch (error) {
      providerLogger.error('manifest', `providers/manifest.json could not be read: ${safeProviderError(error)}`);
      providerLogger.error('manifest', 'No providers are registered — every stream and download request will fall back to an empty result');
      return;
    }

    // 1. Parse every entry; only enabled, structurally valid providers are scheduled.
    for (const entry of entries) {
      if (typeof entry.name !== 'string' || !entry.name) {
        providerLogger.warn('manifest', 'Manifest entry without a "name" is ignored');
        continue;
      }
      this.registeredNames.add(entry.name);
      if (entry.enabled !== true) {
        if (entry.enabled === false) {
          providerLogger.info('manifest', `Provider "${entry.name}" is disabled in the manifest and is never loaded or called`);
        } else {
          providerLogger.warn('manifest', `Provider "${entry.name}" is missing a boolean "enabled" field and is treated as not registered`);
        }
        continue;
      }
      if (typeof entry.module !== 'string' || !entry.module) {
        providerLogger.warn('manifest', `Provider "${entry.name}" has no "module" path and cannot be scheduled`);
        continue;
      }
      if (!Array.isArray(entry.type) || entry.type.length === 0) {
        providerLogger.warn('manifest', `Provider "${entry.name}" declares no media "type" and is skipped for every operation`);
        continue;
      }
      if (!Array.isArray(entry.capabilities) || entry.capabilities.length === 0) {
        providerLogger.warn('manifest', `Provider "${entry.name}" declares no "capabilities" and is skipped for every operation`);
        continue;
      }

      const categories: MediaType[] = [];
      for (const rawType of entry.type) {
        if (typeof rawType === 'string' && (VALID_MANIFEST_TYPES as string[]).includes(rawType)) {
          categories.push(manifestTypeToCategory(rawType as ManifestMediaType));
        } else {
          providerLogger.warn('manifest', `Provider "${entry.name}" has unknown media type "${String(rawType)}" — valid: ${VALID_MANIFEST_TYPES.join(', ')}`);
        }
      }
      if (categories.length === 0) {
        providerLogger.warn('manifest', `Provider "${entry.name}" has no valid media type after validation and is skipped for every operation`);
        continue;
      }

      const supportedIds: string[] = [];
      if (entry.supportedIds !== undefined) {
        if (Array.isArray(entry.supportedIds) && entry.supportedIds.every((id) => typeof id === 'string' && (VALID_ID_SYSTEMS as string[]).includes(id))) {
          supportedIds.push(...(entry.supportedIds as string[]));
        } else {
          providerLogger.warn('manifest', `Provider "${entry.name}" has an invalid "supportedIds" list — valid: ${VALID_ID_SYSTEMS.join(', ')} — treated as [] (title/fuzzy matching only)`);
        }
      }

      for (const rawCapability of entry.capabilities) {
        if (typeof rawCapability !== 'string' || !(VALID_CAPABILITIES as string[]).includes(rawCapability)) {
          providerLogger.warn('manifest', `Provider "${entry.name}" has unknown capability "${String(rawCapability)}" — valid: ${VALID_CAPABILITIES.join(', ')}`);
          continue;
        }
        const priority = this.readPriority(entry, rawCapability as Capability);
        if (priority === null) continue; // missing/invalid priority: reported, provider skipped for this operation only
        for (const category of categories) {
          this.push(category, rawCapability as Capability, {
            name: entry.name as ProviderId,
            module: entry.module,
            supportedIds,
            priority,
          });
        }
      }
    }

    // 2. Per (media type, capability): detect priority conflicts and order survivors.
    this.resolveConflicts();
  }

  /** Returns the priority for a declared capability, or null after emitting a clear warning. */
  private readPriority(entry: ManifestProviderEntry, capability: Capability): number | null {
    const field = PRIORITY_FIELD[capability];
    const raw = entry[field];
    if (raw === undefined || raw === null) {
      providerLogger.warn('manifest', `Provider "${entry.name}" declares "${capability}" but has no "${field}" — skipped for this operation only (other operations still work)`);
      return null;
    }
    const numeric = Number(raw);
    if (!Number.isFinite(numeric) || numeric < 0) {
      providerLogger.warn('manifest', `Provider "${entry.name}" has invalid ${field} "${String(raw)}" — must be a number >= 0 — skipped for this operation only (other operations still work)`);
      return null;
    }
    return numeric;
  }

  private push(category: MediaType, capability: Capability, provider: ScheduledProvider): void {
    const key = `${category}:${capability}`;
    const list = this.scheduled.get(key);
    if (list) list.push(provider);
    else this.scheduled.set(key, [provider]);
  }

  /**
   * Conflicting priorities (two enabled providers sharing a priority for the same
   * media type + capability) are reported once at startup and every provider in the
   * conflict is skipped for that operation only. Conflicts are never resolved
   * silently by alphabetical order or manifest position, and unrelated capabilities
   * of the same providers stay fully registered.
   */
  private resolveConflicts(): void {
    for (const [key, providers] of this.scheduled) {
      const [category, capability] = key.split(':') as [MediaType, Capability];
      const byPriority = new Map<number, ScheduledProvider[]>();
      for (const provider of providers) {
        const group = byPriority.get(provider.priority);
        if (group) group.push(provider);
        else byPriority.set(provider.priority, [provider]);
      }

      const survivors: ScheduledProvider[] = [];
      for (const [priority, group] of [...byPriority.entries()].sort((a, b) => a[0] - b[0])) {
        if (group.length === 1) {
          survivors.push(group[0]);
          continue;
        }
        const names = group.map((provider) => provider.name).join(', ');
        providerLogger.warn(
          'manifest',
          `Priority conflict: ${names} all claim priority ${priority} for ${capability} on ${category} — all are skipped for this operation only`,
        );
      }
      this.scheduled.set(key, survivors);
    }
  }

  /** Providers in manifest priority order for one media type + capability. */
  getOrdered(category: MediaType, capability: Capability): ScheduledProvider[] {
    return this.scheduled.get(`${category}:${capability}`) ?? [];
  }

  isRegistered(name: string): boolean {
    return this.registeredNames.has(name);
  }

  getRegisteredNames(): string[] {
    return [...this.registeredNames];
  }
}

const registry = new ProviderRegistry();
registry.load();
providerLogger.info('manifest', `Provider manifest loaded — registered: ${registry.getRegisteredNames().join(', ') || '(none)'}`);

// Catch a stale ProviderId union early: if the manifest changed but
// internal/providerIds.ts was not regenerated, warn loudly (dev only).
const providerIdsWarning = checkProviderIdsFreshness();
if (providerIdsWarning) providerLogger.warn('manifest', providerIdsWarning);

// ─────────────────────────────────────────────────────────────────────────────
// Dynamic provider loading
//
// Modules are imported on demand (module cache resolves repeat loads) and the
// expected export is resolved by provider name + capability. A module that fails
// to load or lacks the export is reported and skipped, never crashing a request.
// ─────────────────────────────────────────────────────────────────────────────

type ProviderFn = (input: any, config?: any, signal?: AbortSignal) => Promise<unknown>;

const moduleCache = new Map<string, Record<string, unknown>>();

/** Resolves the correct module extension for the current runtime (tsx vs node). */
function resolveModuleSpecifier(specifier: string): string {
  // In production (dist), modules are .js files; in dev (tsx), they're .ts files.
  // The manifest always references .ts, so we swap extension based on __dirname.
  if (import.meta.url.includes('/dist/')) {
    return specifier.replace(/\.ts$/, '.js');
  }
  return specifier;
}

async function loadModule(specifier: string): Promise<Record<string, unknown> | null> {
  const resolved = resolveModuleSpecifier(specifier);
  const cached = moduleCache.get(resolved);
  if (cached) return cached;
  try {
    const mod = (await import(resolved)) as Record<string, unknown>;
    moduleCache.set(resolved, mod);
    return mod;
  } catch (error) {
    providerLogger.error('manifest', `Provider module "${resolved}" failed to import: ${safeProviderError(error)}`);
    return null;
  }
}

function expectedExportName(providerName: string, capability: Capability): string {
  const pascal = providerName.charAt(0).toUpperCase() + providerName.slice(1);
  return `get${pascal}${capability === 'streaming' ? 'Streams' : capability === 'downloading' ? 'Downloads' : 'Subtitles'}`;
}

async function resolveProviderFn(provider: ScheduledProvider, capability: Capability): Promise<ProviderFn | null> {
  const mod = await loadModule(provider.module);
  if (!mod) return null;
  const exportName = expectedExportName(provider.name, capability);
  const fn = mod[exportName];
  if (typeof fn !== 'function') {
    providerLogger.error('manifest', `Provider "${provider.name}" is registered for ${capability} but "${provider.module}" does not export ${exportName} — skipped for this operation`);
    return null;
  }
  return fn as ProviderFn;
}

/** Builds the per-provider configuration object passed as the second argument. */
function providerConfig(name: ProviderId): unknown {
  switch (name) {
    case 'daratech':
      return { baseUrl: env.daratechBase, apiKey: env.daratechKey };
    case 'castle':
      return env.tmdbKey;
    case 'moviesdrive':
      return env.tmdbKey;
    case 'subdl':
      return env.subdlKey;
    case 'opensubtitles':
      return env.opensubtitlesKey;
    case 'jimaku':
      return env.jimakuKey;
    default:
      return undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Provider tester (used by the health monitor)
//
// Tests a single provider in isolation, WITHOUT the fallback chain, so each
// provider's health is measured independently.
// ─────────────────────────────────────────────────────────────────────────────

interface MovieFixture { type: 'movies'; tmdb_id?: number; imdb_id?: string; title: string; year?: number }
interface SeriesFixture { type: 'series'; tmdb_id?: number; imdb_id?: string; title: string; season?: number; episode?: number }
interface AnimeFixture { type: 'anime'; anilist_id?: number; title: string; episode?: number; dub?: boolean }

function eligibleForTest(provider: ScheduledProvider, fixture: MovieFixture | SeriesFixture | AnimeFixture): boolean {
  if (fixture.type === 'anime') return fixture.anilist_id !== undefined;
  const hasTmdb = fixture.tmdb_id !== undefined;
  if (!hasTmdb) return false;
  return true;
}

export const providerTester: ProviderTester = {
  async testStream(name: ProviderId, fixture: AnimeFixture | MovieFixture | SeriesFixture, signal?: AbortSignal): Promise<{ streams: RawStream[]; subtitles: RawSubtitle[] }> {
    const category = fixture.type as MediaType;
    const ordered = registry.getOrdered(category, 'streaming');
    const provider = ordered.find(p => p.name === name);
    if (!provider) return { streams: [], subtitles: [] };
    if (!eligibleForTest(provider, fixture)) return { streams: [], subtitles: [] };

    const fn = await resolveProviderFn(provider, 'streaming');
    if (!fn) return { streams: [], subtitles: [] };

    try {
      const result = (await fn(fixture, providerConfig(name), signal)) as RawStream[];
      if (Array.isArray(result) && result.length) {
        return { streams: result, subtitles: attachedSubtitles(result) };
      }
      return { streams: [], subtitles: [] };
    } catch {
      return { streams: [], subtitles: [] };
    }
  },

  async testDownload(name: ProviderId, fixture: MovieFixture | SeriesFixture, signal?: AbortSignal): Promise<{ downloads: RawDownload[]; subtitles: RawSubtitle[] }> {
    const category = fixture.type as MediaType;
    const ordered = registry.getOrdered(category, 'downloading');
    const provider = ordered.find(p => p.name === name);
    if (!provider) return { downloads: [], subtitles: [] };

    const fn = await resolveProviderFn(provider, 'downloading');
    if (!fn) return { downloads: [], subtitles: [] };

    try {
      const result = (await fn(fixture, providerConfig(name), signal)) as RawDownload[];
      if (Array.isArray(result) && result.length) {
        return { downloads: result, subtitles: [] };
      }
      return { downloads: [], subtitles: [] };
    } catch {
      return { downloads: [], subtitles: [] };
    }
  },

  async testSubtitles(name: ProviderId, fixture: AnimeFixture | MovieFixture | SeriesFixture, signal?: AbortSignal): Promise<{ subtitles: RawSubtitle[] }> {
    const category = fixture.type as MediaType;
    const ordered = registry.getOrdered(category, 'subtitle');
    const provider = ordered.find(p => p.name === name);
    if (!provider) return { subtitles: [] };

    const fn = await resolveProviderFn(provider, 'subtitle');
    if (!fn) return { subtitles: [] };

    // Subtitle providers (SubDL, OpenSubtitles) match on tmdb id, so exercise the
    // tmdb path for the health check: pass the fixture with imdb stripped, leaving
    // tmdb_id as the lookup key. Anime keeps its anilist id.
    const testInput = 'imdb_id' in fixture ? { ...fixture, imdb_id: undefined } : fixture;

    try {
      const result = (await fn(testInput, providerConfig(name), signal)) as RawSubtitle[];
      if (Array.isArray(result) && result.length) {
        return { subtitles: result };
      }
      return { subtitles: [] };
    } catch {
      return { subtitles: [] };
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Request coordination (contracts unchanged)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Which registered providers may run for this input. Shared, capability-aware
 * check (internal/eligibility.ts) applied identically to streaming,
 * downloading, and subtitles so the three capabilities cannot drift apart.
 */
function eligibleForStream(provider: ScheduledProvider, value: any): boolean {
  return isProviderEligible(provider, value);
}

async function streamPass(value: any): Promise<{ streams: RawStream[]; subtitles: RawSubtitle[] }> {
  const streams: RawStream[] = [];
  let subtitles: RawSubtitle[] = [];
  const category = value.type as MediaType;
  const ordered = registry.getOrdered(category, 'streaming');
  const attempted: string[] = [];

  for (const provider of ordered) {
    if (!eligibleForStream(provider, value)) continue;
    if (!isHealthy(provider.name, category as ProviderCategory)) {
      providerLogger.debug(provider.name, `Provider suppressed by health tracker category=${category}`);
      continue;
    }

    const fn = await resolveProviderFn(provider, 'streaming');
    if (!fn) continue;

    attempted.push(provider.name);
    try {
      const result = (await fn(value, providerConfig(provider.name))) as RawStream[];
      if (Array.isArray(result) && result.length) {
        recordSuccess(provider.name, category as ProviderCategory);
        providerLogger.info(provider.name, `Provider returned playable streams category=${category} count=${result.length}`);
        streams.push(...result);
        subtitles = attachedSubtitles(result);
        break;
      }
      recordFailure(provider.name, category as ProviderCategory, 'no usable result');
      providerLogger.warn(provider.name, `Provider returned no usable streams category=${category}`);
    } catch (error) {
      recordFailure(provider.name, category as ProviderCategory, error);
      providerLogger.error(provider.name, `Provider stream request failed category=${category}: ${safeProviderError(error)}`);
    }
  }

  if (!streams.length) {
    providerLogger.error('fallback', `All stream providers exhausted category=${value.type} attempted=${attempted.join(',') || '(none)'}`);
  }

  return { streams, subtitles };
}

// Anime language filter: a request may ask for sub only, dub only, or (absent)
// both. "Both" runs the chain once per audio and merges; the per-result `audio`
// field keeps them distinguishable.
type AudioFilter = 'sub' | 'dub' | 'both';

function audioFilter(language: string | undefined): AudioFilter {
  const lang = String(language ?? '').toLowerCase();
  if (lang === 'sub') return 'sub';
  if (lang === 'dub') return 'dub';
  return 'both';
}

async function streamFor(value: any): Promise<{ streams: RawStream[]; subtitles: RawSubtitle[] }> {
  if (value.type !== 'anime') return streamPass(value);

  const filter = audioFilter(value.language);
  if (filter !== 'both') {
    return streamPass({ ...value, dub: filter === 'dub' });
  }

  // Both: one pass per audio, merged. Sub first so it leads the results list.
  const [sub, dub] = await Promise.all([
    streamPass({ ...value, dub: false }),
    streamPass({ ...value, dub: true }),
  ]);
  return { streams: [...sub.streams, ...dub.streams], subtitles: [...sub.subtitles, ...dub.subtitles] };
}

async function downloadPass(value: any): Promise<{ downloads: RawDownload[]; subtitles: RawSubtitle[] }> {
  const category = value.type as MediaType;
  const ordered = registry.getOrdered(category, 'downloading');
  const attempted: string[] = [];

  for (const provider of ordered) {
    if (!eligibleForStream(provider, value)) continue;
    if (!isHealthy(provider.name, category as ProviderCategory)) {
      providerLogger.debug(provider.name, `Download provider suppressed by health tracker category=${category}`);
      continue;
    }
    const fn = await resolveProviderFn(provider, 'downloading');
    if (!fn) continue;

    attempted.push(provider.name);
    try {
      const result = (await fn(value, providerConfig(provider.name))) as RawDownload[];
      if (Array.isArray(result) && result.length) {
        recordSuccess(provider.name, category as ProviderCategory);
        providerLogger.info(provider.name, `Provider returned downloadable files category=${value.type} count=${result.length}`);
        // Subtitles are media-level: capture whatever the winning provider
        // attached and lift it to the envelope, never nested per download.
        return { downloads: result, subtitles: attachedSubtitles(result) };
      }
      recordFailure(provider.name, category as ProviderCategory, 'no usable result');
      providerLogger.warn(provider.name, `Provider returned no downloadable files category=${value.type}`);
    } catch (error) {
      recordFailure(provider.name, category as ProviderCategory, error);
      providerLogger.error(provider.name, `Provider download request failed category=${value.type}: ${safeProviderError(error)}`);
    }
  }
  providerLogger.error('fallback', `All download providers exhausted category=${value.type} attempted=${attempted.join(',') || '(none)'}`);
  return { downloads: [], subtitles: [] };
}

// Hard ceiling on episodes fetched in one bulk request, so a bad id or a huge
// season can't hammer the provider chain with hundreds of passes.
const BULK_EPISODE_CAP = 60;

/**
 * Stamp the sub/dub audio label onto downloads from a single anime pass, so the
 * merged sub+dub result stays distinguishable. A provider that already set its
 * own audio label wins; otherwise the pass's language is applied.
 */
function tagDownloadAudio(downloads: RawDownload[], audio: 'sub' | 'dub'): RawDownload[] {
  return downloads.map((item) => (item.audio ? item : { ...item, audio }));
}

async function downloadsFor(value: any, query: Record<string, string | undefined> = {}): Promise<{ downloads: RawDownload[]; subtitles: RawSubtitle[] }> {
  // Anime: honor the language filter (sub | dub | both), same as streams.
  if (value.type === 'anime') {
    const filter = audioFilter(value.language);
    if (filter !== 'both') {
      const pass = await downloadPass({ ...value, dub: filter === 'dub' });
      return { downloads: tagDownloadAudio(pass.downloads, filter), subtitles: pass.subtitles };
    }
    const [sub, dub] = await Promise.all([
      downloadPass({ ...value, dub: false }),
      downloadPass({ ...value, dub: true }),
    ]);
    return {
      downloads: [...tagDownloadAudio(sub.downloads, 'sub'), ...tagDownloadAudio(dub.downloads, 'dub')],
      subtitles: [...sub.subtitles, ...dub.subtitles],
    };
  }

  // Bulk series download: no season/episode means "all episodes of one season"
  // (season 1 by default, or ?season=N). Providers fetch one episode per call, so
  // the layer enumerates episodes (count from TMDB) and merges the passes.
  if (value.type !== 'series' || query.season || query.episode) {
    return downloadPass(value);
  }

  const season = Number(query.season ?? 1) || 1;
  const count = await seasonEpisodeCount(value.tmdb_id, season);
  if (count <= 0) {
    providerLogger.warn('bulk', `Could not determine episode count for tmdb=${value.tmdb_id} season=${season}; falling back to single pass`);
    return downloadPass({ ...value, season, episode: 1 });
  }

  const episodes = Math.min(count, BULK_EPISODE_CAP);
  providerLogger.info('bulk', `Bulk download tmdb=${value.tmdb_id} season=${season} episodes=1..${episodes} (cap=${BULK_EPISODE_CAP})`);

  const collected: RawDownload[] = [];
  const collectedSubtitles: RawSubtitle[] = [];
  // Sequential to stay gentle on providers; each pass is its own fallback chain.
  for (let episode = 1; episode <= episodes; episode++) {
    const pass = await downloadPass({ ...value, season, episode });
    collected.push(...pass.downloads);
    collectedSubtitles.push(...pass.subtitles);
  }
  return { downloads: collected, subtitles: collectedSubtitles };
}

// ── Subtitles: standalone provider chain ──
//
// Same first-success fallback model as streams/downloads: providers are tried in
// priority order and the first one returning at least one track wins; empty or
// failing results fall through to the next provider.

async function subtitlePass(value: ProviderInput): Promise<RawSubtitle[]> {
  const category = value.type as MediaType;
  const ordered = registry.getOrdered(category, 'subtitle');
  const attempted: string[] = [];

  for (const provider of ordered) {
    if (!eligibleForStream(provider, value)) continue;
    if (!isHealthy(provider.name, category as ProviderCategory)) {
      providerLogger.debug(provider.name, `Subtitle provider suppressed by health tracker category=${category}`);
      continue;
    }
    const fn = await resolveProviderFn(provider, 'subtitle');
    if (!fn) continue;

    attempted.push(provider.name);
    try {
      const result = (await fn(value, providerConfig(provider.name))) as RawSubtitle[];
      if (Array.isArray(result) && result.length) {
        recordSuccess(provider.name, category as ProviderCategory);
        providerLogger.info(provider.name, `Subtitle provider returned tracks category=${category} count=${result.length}`);
        return result;
      }
      recordFailure(provider.name, category as ProviderCategory, 'no usable result');
      providerLogger.debug(provider.name, `Subtitle provider returned no tracks category=${category}`);
    } catch (error) {
      recordFailure(provider.name, category as ProviderCategory, error);
      providerLogger.error(provider.name, `Subtitle provider request failed category=${category}: ${safeProviderError(error)}`);
    }
  }

  providerLogger.info('subtitles', `No subtitle tracks found category=${value.type} attempted=${attempted.join(',') || '(none)'}`);
  return [];
}

/**
 * Seal SubDL archive references into /subtitles/p capability urls so the result
 * url is directly playable. Other providers (OpenSubtitles, Jimaku) already
 * return direct file urls and pass through untouched. A SubDL track that fails to
 * seal (no secret) is dropped rather than exported as an unplayable archive.
 */
async function sealSubdlUrls(subtitles: RawSubtitle[], origin: string): Promise<RawSubtitle[]> {
  const sealed = await Promise.all(subtitles.map(async (subtitle) => {
    if (subtitle.provider !== 'subdl') return subtitle;
    const url = await createSubtitleProxyUrl(env.subtitleTokenSecret, subtitle, origin);
    return url ? { ...subtitle, url } : null;
  }));
  return sealed.filter((item): item is RawSubtitle => item !== null);
}

await app.register(cors, {
  origin: ['https://media.byspun.xyz', 'https://torii.byspun.xyz'],
  methods: ['GET', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-Internals-Key', 'X-Admin-Key', 'X-Log-Upload-Key'],
});

app.addHook('onRequest', async (request, reply) => {
  const requestPath = new URL(request.url, 'http://provider.local').pathname;
  if (requestPath === '/health') return;
  // The subtitle proxy is browser-facing: the capability token IS the auth.
  if (requestPath === '/subtitles/p') return;
  if (requestPath.startsWith('/admin/')) {
    if (!env.adminKey) {
      return reply.code(503).send({
        code: 'ADMIN_DISABLED',
        error: 'Administration disabled',
        description: 'The provider administration surface has not been enabled on this Render service.',
        action: 'Configure the administrator key before retrying.',
      });
    }
    if (request.headers['x-admin-key'] !== env.adminKey) {
      return reply.code(401).send({
        code: 'UNAUTHORIZED',
        error: 'Administrator authentication required',
        description: 'This management request was not authenticated.',
        action: 'Send the X-Admin-Key header configured for the Render service.',
      });
    }
    return;
  }
  // Gateway auth removed: stream/download/subtitles endpoints are public.
  // Admin (`/admin/*`) and the subtitle capability token (`/subtitles/p`) above
  // remain the only gated surfaces.
});

app.addHook('onResponse', async (request, reply) => {
  const requestPath = request.url.split('?')[0];
  providerLogger.info('request', `${request.method} ${requestPath} status=${reply.statusCode}`);
});

app.get('/health', async () => {
  return healthMonitor.getHealthSummary();
});

// ─────────────────────────────────────────────────────────────────────────────
// REST endpoints
//
//   GET /stream/:type/:idSystem/:id
//   GET /download/:type/:idSystem/:id
//   GET /subtitles/:type/:idSystem/:id
//   GET /stream/:type/search?title=&year=&season=&episode=&language=
//   GET /download/:type/search?...
//   GET /subtitles/:type/search?...
//
// The path vocabulary is movies | series | anime (matching the manifest). ID
// routes resolve title/year internally (internal/resolver.ts) so the caller
// supplies only an ID; search routes take title/year directly. The `search`
// segment is positional with :idSystem and is disambiguated in the handler.
//
// `?language=` is an audio preference (sub | dub) for streams/downloads, and a
// subtitle language filter (e.g. en, ja, pt) for /subtitles — see
// filterSubtitlesByLanguage().
// ─────────────────────────────────────────────────────────────────────────────

const VALID_PATH_TYPES = ['movies', 'series', 'anime'] as const;
const ROUTE_ID_SYSTEMS = ['tmdb', 'imdb', 'anilist', 'mal'] as const;
type PathType = typeof VALID_PATH_TYPES[number];

/** movies → movie, series → series, anime → anime. */
function pathTypeToCategory(value: string): MediaType | null {
  if (value === 'movies') return 'movies';
  if (value === 'series') return 'series';
  if (value === 'anime') return 'anime';
  return null;
}

/** Anime language (audio preference) → dub flag. Defaults to sub. */
function languageToDub(language: string | undefined): boolean {
  return String(language ?? '').toLowerCase() === 'dub';
}

interface RouteContext {
  type: PathType;
  category: MediaType;
  query: Record<string, string | undefined>;
}

/** Validates the shared :type segment and parses query params. Returns an error string or a context. */
function parseRoute(request: any): RouteContext | string {
  const params = request.params as Record<string, string>;
  const type = String(params.type ?? '').toLowerCase();
  if (!(VALID_PATH_TYPES as readonly string[]).includes(type)) {
    return `Unknown media type "${params.type}" — valid: ${VALID_PATH_TYPES.join(', ')}.`;
  }
  return { type: type as PathType, category: pathTypeToCategory(type)!, query: request.query as Record<string, string | undefined> };
}

/** Builds a provider input from a resolved title + route context, or an error string. */
function buildInput(ctx: RouteContext, resolved: ResolvedTitle): ProviderInput | string {
  if (ctx.category === 'anime') {
    // Search routes may supply only a title with no AniList/MAL id yet; use 0 as
    // a "match by title" sentinel so title-only anime providers still run.
    const anilistId = resolved.anilist_id ?? 0;
    const language = String(ctx.query.language ?? '').toLowerCase();
    return {
      type: 'anime',
      anilist_id: anilistId,
      mal_id: resolved.mal_id ?? null,
      title: resolved.title,
      episode: parseEpisode(ctx.query.episode),
      dub: languageToDub(ctx.query.language),
      language: language === 'sub' || language === 'dub' ? language : undefined,
    };
  }

  // tmdb_id 0 is a "match by title" sentinel for search routes; ID routes always
  // arrive here with a resolved tmdb_id (failures return 404 before this point).
  const base = {
    tmdb_id: resolved.tmdb_id ?? 0,
    imdb_id: resolved.imdb_id ?? null,
    title: resolved.title,
    year: resolved.year,
  };

  if (ctx.category === 'series') {
    const { season, episode } = parseSeasonEpisode(ctx.query);
    return { type: 'series', ...base, season, episode };
  }
  return { type: 'movies', ...base };
}

function parseEpisode(value: string | undefined): number {
  const n = Number(value ?? 1);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 1;
}

function parseSeasonEpisode(query: Record<string, string | undefined>): { season: number; episode: number } {
  const season = Number(query.season ?? 1);
  const episode = Number(query.episode ?? 1);
  return {
    season: Number.isFinite(season) && season > 0 ? Math.trunc(season) : 1,
    episode: Number.isFinite(episode) && episode > 0 ? Math.trunc(episode) : 1,
  };
}

// ── Shared dispatchers: take a provider input, run the existing fallback chain. ──

/** Echoed request identity for the response envelope (search routes pass the resolved id). */
interface ResponseMeta {
  id: number | string;
  idSystem: IdSystem;
}

function envelope(title: string, type: ProviderCategory, meta: ResponseMeta, media: MediaKind, results: UniversalResponse['results'], subtitles?: UniversalResponse['subtitles']): UniversalResponse {
  // Field order is the contract: media information, then results, then the
  // media-level subtitles last. `subtitles` is omitted entirely when empty so
  // non-stream responses keep their exact shape.
  return {
    title,
    type,
    id: meta.id,
    idSystem: meta.idSystem,
    media,
    results,
    ...(subtitles && subtitles.length ? { subtitles } : {}),
  };
}

async function dispatchStream(value: ProviderInput, meta: ResponseMeta, reply: any, _request: any): Promise<Response> {
  const result = await streamFor(value);
  if (!result.streams.length) {
    return reply.code(503).send({
      code: 'STREAMS_UNAVAILABLE',
      error: 'No playable streams found',
      description: 'No usable stream was found across the available infrastructure.',
      action: 'Try again later or select another title.',
    });
  }
  const results = normalizeStreams(limitStreamsPerQuality(result.streams));
  // Subtitles are media-level: taken from whatever the winning provider attached
  // and returned once at the top level, never nested inside a stream result.
  const subtitles = normalizeSubtitles(result.subtitles);
  return reply.send(envelope(value.title, value.type as ProviderCategory, meta, 'streams', results, subtitles));
}

async function dispatchDownload(value: ProviderInput, meta: ResponseMeta, reply: any, request: any): Promise<Response> {
  // Bulk (no season/episode on a series) is enumerated inside downloadsFor.
  const result = await downloadsFor(value, request.query as Record<string, string | undefined>);
  if (!result.downloads.length) {
    return reply.code(503).send({
      code: 'DOWNLOADS_UNAVAILABLE',
      error: 'No downloads found',
      description: 'No usable download was found across the available infrastructure.',
      action: 'Try again later or choose another quality.',
    });
  }
  // Drop the 0:0 "ungrouped" sentinel; real episodes carry season/episode.
  const results = normalizeDownloads(groupDownloads(result.downloads));
  // Subtitles are media-level (same as streams): normalised through the shared
  // pipeline and returned once at the top level, never nested per download.
  const subtitles = normalizeSubtitles(result.subtitles);
  return reply.send(envelope(value.title, value.type as ProviderCategory, meta, 'downloads', results, subtitles));
}

async function dispatchSubtitles(value: ProviderInput, meta: ResponseMeta, reply: any, request: any): Promise<Response> {
  const raw = await subtitlePass(value);
  // SubDL archives are sealed into playable /subtitles/p urls; other providers
  // already return direct file urls and pass through.
  const sealed = await sealSubdlUrls(raw, publicOrigin(request));
  const normalized = normalizeSubtitles(sealed);
  const results = filterByLanguage(normalized, request.query?.language);
  return reply.send(envelope(value.title, value.type as ProviderCategory, meta, 'subtitles', results));
}

/**
 * Origin for browser-facing links. Prefers the configured PUBLIC_BASE_URL so a
 * spoofed Host header can't poison generated urls; only falls back to the
 * request origin when no valid configuration exists.
 */
function publicOrigin(request: any): string {
  const configured = env.publicBaseUrl;
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
    } catch {
      // fall through to request origin
    }
  }
  return `${request.protocol}://${request.headers.host}`;
}

/**
 * Batch downloads arrive as a flat list spanning many episodes. Expand them into
 * one DownloadResult per file, tagging each with its season/episode so the flat
 * results[] stays self-describing (replaces the old grouped sub-objects).
 */
function groupDownloads(values: RawDownload[]): RawDownload[] {
  return values.filter((item) => (item.season ?? 0) !== 0 || (item.episode ?? 0) !== 0);
}

// ── Capability registrars. Each wires the ID route + the search route. ──

function registerCapability(
  capability: 'stream' | 'download' | 'subtitles',
  dispatch: (value: ProviderInput, meta: ResponseMeta, reply: any, request: any) => Promise<Response>,
): void {
  const path = capability === 'subtitles' ? '/subtitles' : `/${capability}`;

  // ID-based: /<cap>/:type/:idSystem/:id
  app.get(`${path}/:type/:idSystem/:id`, async (request, reply) => {
    const parsed = parseRoute(request);
    if (typeof parsed === 'string') return reply.code(400).send(badRequest(parsed));
    const params = request.params as Record<string, string>;
    const idSystem = String(params.idSystem ?? '').toLowerCase();
    if (!(ROUTE_ID_SYSTEMS as readonly string[]).includes(idSystem)) {
      return reply.code(400).send(badRequest(`Unknown id system "${params.idSystem}" — valid: ${ROUTE_ID_SYSTEMS.join(', ')}.`));
    }
    if (!params.id || !params.id.trim()) return reply.code(400).send(badRequest('Missing content id.'));

    const resolved = await resolveTitle(parsed.category, idSystem as IdSystem, String(params.id), env.tmdbKey);
    if (!resolved) {
      return reply.code(404).send({
        code: 'NOT_FOUND',
        error: 'Content not found',
        description: `No ${parsed.type} matched ${idSystem}/${params.id}.`,
        action: 'Check the id and id system, or use the search endpoint.',
      });
    }
    const built = buildInput(parsed, resolved);
    if (typeof built === 'string') return reply.code(400).send(badRequest(built));
    // Echo the requested id/idSystem verbatim — never the translated value.
    const meta: ResponseMeta = { id: String(params.id), idSystem: idSystem as IdSystem };
    return dispatch(built, meta, reply, request);
  });

  // Search-based: /<cap>/:type/search?title=&year=
  app.get(`${path}/:type/search`, async (request, reply) => {
    const parsed = parseRoute(request);
    if (typeof parsed === 'string') return reply.code(400).send(badRequest(parsed));
    const title = String(parsed.query.title ?? '').trim();
    if (!title) return reply.code(400).send(badRequest('Missing required "title" query parameter.'));

    const year = parsed.query.year ? Number(parsed.query.year) : null;
    const resolved: ResolvedTitle = {
      title,
      year: Number.isFinite(year ?? NaN) ? year : null,
      tmdb_id: Number(parsed.query.tmdb_id) || null,
      imdb_id: parsed.query.imdb_id ?? null,
      anilist_id: Number(parsed.query.anilist_id) || null,
      mal_id: Number(parsed.query.mal_id) || null,
    };

    // Resolve whatever ids we can from the title so id-based providers stay
    // eligible, but never require it — title-only providers (daratech) still run
    // when no upstream id is found.
    if (parsed.category === 'anime') {
      if (resolved.anilist_id == null) resolved.anilist_id = await resolveAnimeIdByTitle(title);
      if (resolved.anilist_id == null && resolved.mal_id == null) {
        // No anime id at all: title-only anime providers may still match.
      }
    } else if (resolved.tmdb_id == null) {
      resolved.tmdb_id = await resolveTmdbIdByTitle(title, year, parsed.category);
    }

    const built = buildInput(parsed, resolved);
    if (typeof built === 'string') return reply.code(400).send(badRequest(built));
    // Search has no caller-supplied id: echo the resolved canonical id (lean a).
    const meta: ResponseMeta = searchMeta(parsed.category, resolved);
    return dispatch(built, meta, reply, request);
  });
}

/** Picks the resolved canonical id + its system to echo for search responses. */
function searchMeta(category: MediaType, resolved: ResolvedTitle): ResponseMeta {
  if (category === 'anime') {
    if (resolved.anilist_id != null) return { id: resolved.anilist_id, idSystem: 'anilist' };
    if (resolved.mal_id != null) return { id: resolved.mal_id, idSystem: 'mal' };
    return { id: '', idSystem: 'anilist' };
  }
  if (resolved.tmdb_id != null) return { id: resolved.tmdb_id, idSystem: 'tmdb' };
  if (resolved.imdb_id) return { id: resolved.imdb_id, idSystem: 'imdb' };
  return { id: '', idSystem: 'tmdb' };
}

function badRequest(description: string) {
  return { code: 'BAD_REQUEST', error: 'Malformed request', description, action: 'Check the request parameters and retry.' };
}

function titleNotFound(title: string) {
  return { code: 'NOT_FOUND', error: 'Content not found', description: `No match for "${title}".`, action: 'Try a different title or year.' };
}

// Best-effort TMDB id lookup by title (+ optional year) for the search route.
// Returns null when TMDB is unreachable or has no match; title-only providers
// still run via the tmdb_id 0 sentinel in buildInput.
async function resolveTmdbIdByTitle(title: string, year: number | null, category: MediaType): Promise<number | null> {
  if (!env.tmdbKey) return null;
  const seg = category === 'series' ? 'tv' : 'movie';
  try {
    const params = new URLSearchParams({ api_key: env.tmdbKey, query: title });
    if (year) params.set('year', String(year));
    const res = await fetch(`https://api.themoviedb.org/3/search/${seg}?${params.toString()}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const data = await res.json() as any;
    const id = data?.results?.[0]?.id;
    return Number.isFinite(id) ? Number(id) : null;
  } catch {
    return null;
  }
}

// Best-effort episode count for a season (bulk download enumeration).
// Returns 0 when TMDB is unreachable or the season is unknown.
async function seasonEpisodeCount(tmdbId: number, season: number): Promise<number> {
  if (!env.tmdbKey || !tmdbId) return 0;
  try {
    const res = await fetch(`https://api.themoviedb.org/3/tv/${tmdbId}/season/${season}?api_key=${encodeURIComponent(env.tmdbKey)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return 0;
    const data = await res.json() as any;
    // The season endpoint reports episodes as an array; episode_count isn't always
    // present, so prefer the array length and fall back to the field.
    const fromArray = Array.isArray(data?.episodes) ? data.episodes.length : 0;
    const fromField = Number(data?.episode_count);
    const count = fromArray || (Number.isFinite(fromField) && fromField > 0 ? Math.trunc(fromField) : 0);
    return count > 0 ? count : 0;
  } catch {
    return 0;
  }
}

// Best-effort AniList id lookup by title for the anime search route.
async function resolveAnimeIdByTitle(title: string): Promise<number | null> {
  try {
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        query: 'query($q:String){Page(perPage:1){media(search:$q,type:ANIME){id}}}',
        variables: { q: title },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await res.json() as any;
    const id = payload?.data?.Page?.media?.[0]?.id;
    return Number.isFinite(id) ? Number(id) : null;
  } catch {
    return null;
  }
}

registerCapability('stream', dispatchStream);
registerCapability('download', dispatchDownload);
registerCapability('subtitles', dispatchSubtitles);

// GET /subtitles/p?t=<capability-token>
// Provider-layer subtitle proxy. SubDL results are archives, so the /subtitles
// flow seals each into a token and exports a url here; this endpoint verifies the
// token, fetches + unzips + converts the track to VTT, and streams it. Public (no
// internals key): the token is the capability. OpenSubtitles/Jimaku never use
// this — they return direct file urls.
app.get('/subtitles/p', async (request, reply) => {
  const token = String((request.query as Record<string, string | undefined>).t ?? '');
  if (!token) return reply.code(400).send({ code: 'BAD_REQUEST', error: 'Missing subtitle reference.' });
  const served = await serveSubtitleToken(env.subtitleTokenSecret, token);
  if (!served) return reply.code(403).send({ code: 'SECURE_LINK_ERROR', error: 'Invalid or expired subtitle reference.' });
  return reply
    .header('Content-Type', 'text/vtt; charset=utf-8')
    .header('Content-Disposition', `inline; filename="${served.languageCode || 'subtitle'}.vtt"`)
    .header('Cache-Control', 'private, max-age=900')
    .header('X-Content-Type-Options', 'nosniff')
    .send(served.body);
});

app.post('/admin/logs/flush', async (_request, reply) => {
  const result = await flushProviderLogs();
  providerLogger.info('logs', `Provider logs flushed date=${result.date} uploaded=${result.uploaded}`);
  return reply.send({ success: true, ...result, message: 'Current provider log flushed and archived.' });
});

app.setErrorHandler((_error, _request, reply) => reply.code(500).send({
  code: 'INTERNAL_ERROR',
  error: 'Unexpected error',
  description: 'The provider gateway could not complete the request.',
  action: 'Please try again later.',
}));

startProviderLogArchiver();

// Register resolution functions with health monitor after both are defined
healthMonitor.setResolutionFunctions(streamFor, downloadsFor, { testStream: providerTester.testStream.bind(providerTester), testDownload: providerTester.testDownload.bind(providerTester), testSubtitles: providerTester.testSubtitles.bind(providerTester) }, (name) => {
  // A subtitle provider with no key configured can't be tested — report unknown.
  switch (name) {
    case 'subdl': return Boolean(env.subdlKey);
    case 'opensubtitles': return Boolean(env.opensubtitlesKey);
    case 'jimaku': return Boolean(env.jimakuKey);
    default: return true;
  }
});

// Hydrate persisted request-time health records before serving (best-effort;
// no-op when DATABASE_URL is not configured).
hydrateHealthRecords().catch((error) => providerLogger.warn('health', `Health hydration skipped: ${String(error)}`));

// Start health monitor scheduler (now with test functions available)
healthMonitor.startScheduler();

process.on('SIGTERM', async () => {
  healthMonitor.stopScheduler();
  await flushProviderLogs();
  process.exit(0);
});
process.on('SIGINT', async () => {
  healthMonitor.stopScheduler();
  await flushProviderLogs();
  process.exit(0);
});

await app.listen({ port: Number(process.env.PORT ?? 10000), host: '0.0.0.0' });
providerLogger.info('startup', `Provider service listening on port ${process.env.PORT ?? 10000}`);
