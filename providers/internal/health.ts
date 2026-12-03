// ─────────────────────────────────────────────────────────────────────────────
// Provider Health Tracking
//
// Two-layer system:
//  1. Request-time health tracking (existing): tracks consecutive failures per
//     (provider, category) and suppresses providers after 3 failures in 60s.
//  2. Background health monitoring (new): runs actual resolution requests
//     against test fixtures at startup and every 3 hours, producing the
//     per-provider health endpoint response.
// ─────────────────────────────────────────────────────────────────────────────

import { providerLogger } from './logging.js';
import { readManifestEntries, type ManifestProviderEntry } from './manifest.js';
import type { ProviderCategory, ProviderHealthRecord, ProviderId } from './types.js';

// ─── Health state persistence ──────────────────────────────────────────────────
//
// Health results live in an in-memory Map for fast request-time reads, but are
// mirrored to shared persistent storage so a restart (or a second service
// instance) does not reset them. Storage is optional: when DATABASE_URL is not
// configured the monitor keeps the in-memory Map as a safe fallback and never
// blocks provider resolution. `postgres` is already a project dependency and is
// the deployment's shared store, so it is used here without new infrastructure.

// The postgres tag function: callable as a template tag AND as a helper to
// build insert/update values (db(record)). Typed loosely to allow both forms.
type Sql = {
  (strings: TemplateStringsArray, ...values: any[]): any;
  (record: Record<string, unknown>): any;
};

let sql: Sql | null = null;
let persistenceInit: Promise<void> | null = null;

/**
 * Initializes persistence once. Uses `postgres` (already a project dependency)
 * against DATABASE_URL — the deployment's shared store. When DATABASE_URL is not
 * configured, or the connection fails, the monitor keeps the in-memory Map as a
 * safe fallback and never blocks provider resolution.
 */
async function initPersistence(): Promise<void> {
  const connection = process.env.DATABASE_URL;
  if (!connection) {
    providerLogger.info('health', 'DATABASE_URL not set — health state is in-memory only (safe fallback)');
    return;
  }
  try {
    const { default: postgres } = await import('postgres');
    sql = postgres(connection, { max: 4, idle_timeout: 20, connect_timeout: 10 }) as Sql;
    providerLogger.info('health', 'Health state persistence enabled (postgres)');
  } catch (error) {
    providerLogger.warn('health', `Health persistence unavailable — using in-memory fallback: ${String(error)}`);
    sql = null;
  }
}

function getSql(): Sql | null {
  if (!persistenceInit) persistenceInit = initPersistence();
  return sql;
}

let schemaReady: Promise<void> | null = null;

async function ensureSchema(): Promise<void> {
  const db = getSql();
  if (!db) return;
  if (!schemaReady) {
    schemaReady = (async () => {
      await db`CREATE TABLE IF NOT EXISTS provider_health (
        provider_id text NOT NULL,
        content_type text NOT NULL,
        status text NOT NULL,
        last_success_at text,
        last_failure_at text,
        consecutive_failures integer NOT NULL DEFAULT 0,
        last_error text,
        checked_at text NOT NULL,
        PRIMARY KEY (provider_id, content_type)
      )`;
    })();
  }
  await schemaReady;
}

/** Loads persisted request-time records into the in-memory map (best-effort). */
export async function hydrateHealthRecords(): Promise<void> {
  await getSql();
  const db = sql;
  if (!db) return;
  try {
    await ensureSchema();
    const rows = await db`SELECT * FROM provider_health`;
    let count = 0;
    for (const row of rows) {
      const id = `${row.provider_id}:${row.content_type}`;
      if (!records.has(id)) {
        records.set(id, {
          provider_id: row.provider_id as ProviderId,
          content_type: row.content_type as ProviderCategory,
          status: row.status as ProviderHealthRecord['status'],
          last_success_at: (row.last_success_at as string | null) ?? null,
          last_failure_at: (row.last_failure_at as string | null) ?? null,
          consecutive_failures: Number(row.consecutive_failures ?? 0),
          last_error: (row.last_error as string | null) ?? null,
          checked_at: (row.checked_at as string | null) ?? new Date().toISOString(),
        });
        count++;
      }
    }
    providerLogger.info('health', `Hydrated ${count} persisted health record(s)`);
  } catch (error) {
    providerLogger.warn('health', `Health record hydration failed — continuing in-memory: ${String(error)}`);
  }
}

/** Upserts a single request-time record to persistent storage (fire-and-forget). */
function persistRecord(record: ProviderHealthRecord): void {
  void (async () => {
    await getSql();
    const db = sql;
    if (!db) return;
    try {
      await ensureSchema();
      const values = db(record as unknown as Record<string, unknown>);
      await db`INSERT INTO provider_health ${values} ON CONFLICT (provider_id, content_type) DO UPDATE SET ${values}`;
    } catch (error) {
      providerLogger.debug('health', `Health record persist skipped: ${String(error)}`);
    }
  })();
}

// ─── Request-time health tracking ──────────────────────────────────────────────

const records = new Map<string, ProviderHealthRecord>();
const SUPPRESSION_FAILURES = 3;
const SUPPRESSION_MS = 60_000;

function key(providerId: ProviderId, category: ProviderCategory): string {
  return `${providerId}:${category}`;
}

function getOrCreate(providerId: ProviderId, category: ProviderCategory): ProviderHealthRecord {
  const id = key(providerId, category);
  const current = records.get(id);
  if (current) return current;
  const created: ProviderHealthRecord = {
    provider_id: providerId,
    content_type: category,
    status: 'healthy',
    last_success_at: null,
    last_failure_at: null,
    consecutive_failures: 0,
    last_error: null,
    checked_at: new Date().toISOString(),
  };
  records.set(id, created);
  return created;
}

export function recordSuccess(providerId: ProviderId, category: ProviderCategory): void {
  const record = getOrCreate(providerId, category);
  record.status = 'healthy';
  record.last_success_at = new Date().toISOString();
  record.consecutive_failures = 0;
  record.last_error = null;
  record.checked_at = new Date().toISOString();
  persistRecord({ ...record });
}

export function recordFailure(providerId: ProviderId, category: ProviderCategory, error: unknown): void {
  const record = getOrCreate(providerId, category);
  record.last_failure_at = new Date().toISOString();
  record.consecutive_failures += 1;
  record.last_error = error instanceof Error ? error.message.slice(0, 240) : String(error ?? 'provider failure').slice(0, 240);
  record.status = record.consecutive_failures >= SUPPRESSION_FAILURES ? 'down' : 'degraded';
  record.checked_at = new Date().toISOString();
  persistRecord({ ...record });
}

export function isHealthy(providerId: ProviderId, category: ProviderCategory): boolean {
  const record = getOrCreate(providerId, category);
  if (record.status !== 'down') return true;
  if (!record.last_failure_at) return true;
  return Date.now() - Date.parse(record.last_failure_at) >= SUPPRESSION_MS;
}

export function getHealthRecords(): ProviderHealthRecord[] {
  return [...records.values()].map((record) => ({ ...record }));
}

// ─── Background health monitoring ──────────────────────────────────────────────

export type ProviderHealthStatus = 'healthy' | 'degraded' | 'down' | 'unknown';

export interface ProviderHealthResult {
  provider: string;
  status: ProviderHealthStatus;
  responseTimeMs: number | null;
  checkedAt: string | null;
  error?: string;
}

interface HealthCheckJob {
  provider: string;
  capability: 'streaming' | 'downloading' | 'subtitle';
  fixture: TestFixture;
}

// Hardcoded test fixtures per media type
// These are chosen to be widely available across providers and to exercise
// the most common resolution paths. Providers that need specific quirks
// (encrypted APIs, cookie sessions, etc.) are handled by the provider
// implementation itself, not by the health check.
const MOVIE_FIXTURE = {
  type: 'movies' as const,
  title: 'Inception',
  year: 2010,
  tmdb_id: 27205,
  imdb_id: 'tt1375666',
};

const SERIES_FIXTURE = {
  type: 'series' as const,
  title: 'Breaking Bad',
  year: 2008,
  tmdb_id: 1396,
  imdb_id: 'tt0903747',
  season: 1,
  episode: 1,
};

// Use Naruto (anilist_id=20) as the anime fixture — it's one of the most
// widely available anime across providers and exercises the core resolution
// path. Attack on Titan (16498) is also widely available but some providers
// have catalog quirks with it.
const ANIME_FIXTURE = {
  type: 'anime' as const,
  title: 'Naruto',
  year: 2002,
  anilist_id: 20,
  mal_id: 20,
  episode: 1,
  dub: false,
};

// Fallback fixtures for providers that need different data
const ANIME_FALLBACK_FIXTURE = {
  type: 'anime' as const,
  title: 'Attack on Titan',
  year: 2013,
  anilist_id: 16498,
  mal_id: 16498,
  episode: 1,
  dub: false,
};

type TestFixture = typeof MOVIE_FIXTURE | typeof SERIES_FIXTURE | typeof ANIME_FIXTURE | typeof ANIME_FALLBACK_FIXTURE;

function selectFixture(entry: ManifestProviderEntry): TestFixture | null {
  const types = (entry.type ?? []) as string[];

  // Prefer anime if supported — use Naruto (more widely available)
  if (types.includes('anime')) {
    return ANIME_FIXTURE;
  }
  // Prefer series if supported
  if (types.includes('series')) {
    return SERIES_FIXTURE;
  }
  // Default to movie
  if (types.includes('movies')) {
    return MOVIE_FIXTURE;
  }
  return null;
}

function selectCapability(entry: ManifestProviderEntry): 'streaming' | 'downloading' | 'subtitle' {
  const capabilities = (entry.capabilities ?? []) as string[];
  // Prefer streaming for health checks, then downloading, then subtitle.
  if (capabilities.includes('streaming')) return 'streaming';
  if (capabilities.includes('downloading')) return 'downloading';
  return 'subtitle';
}

function isValidFixtureForProvider(fixture: TestFixture, entry: ManifestProviderEntry): boolean {
  const supportedIds = new Set((entry.supportedIds ?? []) as string[]);
  const types = (entry.type ?? []) as string[];

  // Check if the fixture's media type is supported
  const fixtureType = fixture.type;
  const manifestType = fixtureType === 'movies' ? 'movies' : fixtureType === 'series' ? 'series' : 'anime';
  if (!types.includes(manifestType)) return false;

  // If provider has specific ID requirements, check if fixture provides them
  if (supportedIds.size > 0) {
    if (fixtureType === 'movies' || fixtureType === 'series') {
      if (!supportedIds.has('tmdb') && !supportedIds.has('imdb')) {
        return false;
      }
    }
    if (fixtureType === 'anime') {
      if (!supportedIds.has('anilist') && !supportedIds.has('mal')) {
        return false;
      }
    }
  }

  return true;
}

function isValidFixtureForProviderWithFallback(fixture: TestFixture, entry: ManifestProviderEntry): boolean {
  // First check the primary fixture
  if (isValidFixtureForProvider(fixture, entry)) return true;

  // If primary fixture is anime and provider supports anime, check fallback fixture
  if (fixture.type === 'anime' && isValidFixtureForProvider(ANIME_FALLBACK_FIXTURE, entry)) return true;

  return false;
}

export class HealthMonitor {
  private results = new Map<string, ProviderHealthResult>();
  private isRunning = false;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private manifestEntries: ManifestProviderEntry[] = [];
  private lastHealthCheckAt: Date | null = null;
  private streamForFn: ((value: any) => Promise<{ streams: any[]; subtitles: any[] }>) | null = null;
  private downloadsForFn: ((value: any) => Promise<{ downloads: any[]; subtitles: any[] }>) | null = null;
  private testStreamFn: ((name: string, fixture: any, signal?: AbortSignal) => Promise<{ streams: any[]; subtitles: any[] }>) | null = null;
  private testDownloadsFn: ((name: string, fixture: any, signal?: AbortSignal) => Promise<{ downloads: any[]; subtitles: any[] }>) | null = null;
  private testSubtitlesFn: ((name: string, fixture: any, signal?: AbortSignal) => Promise<{ subtitles: any[] }>) | null = null;
  /**
   * Reports whether a provider has the credentials it needs to be tested. A
   * provider whose key is missing is reported as "unknown" (not "down") — it
   * wasn't tested, so a failure would be misleading.
   */
  private isProviderConfigured: (name: string) => boolean = () => true;

  /** Per-check timeout in ms. Overridable for tests; defaults to 120s. */
  private timeoutMs: number;

  constructor(timeoutMs = 120_000) {
    this.timeoutMs = timeoutMs;
    this.loadManifest();
  }

  private loadManifest(): void {
    try {
      this.manifestEntries = readManifestEntries();
    } catch (error) {
      providerLogger.error('health', `Failed to load manifest: ${String(error)}`);
      this.manifestEntries = [];
    }
  }

  /** Set the resolution functions after they're defined in index.ts */
  setResolutionFunctions(
    streamFor: (value: any) => Promise<{ streams: any[]; subtitles: any[] }>,
    downloadsFor: (value: any) => Promise<{ downloads: any[]; subtitles: any[] }>,
    tester?: {
      testStream: (name: string, fixture: any, signal?: AbortSignal) => Promise<{ streams: any[]; subtitles: any[] }>;
      testDownload: (name: string, fixture: any, signal?: AbortSignal) => Promise<{ downloads: any[]; subtitles: any[] }>;
      testSubtitles: (name: string, fixture: any, signal?: AbortSignal) => Promise<{ subtitles: any[] }>;
    },
    isProviderConfigured?: (name: string) => boolean,
  ): void {
    this.streamForFn = streamFor;
    this.downloadsForFn = downloadsFor;
    if (tester) {
      this.testStreamFn = tester.testStream;
      this.testDownloadsFn = tester.testDownload;
      this.testSubtitlesFn = tester.testSubtitles;
    }
    if (isProviderConfigured) this.isProviderConfigured = isProviderConfigured;
  }

  /** Get all enabled providers that should be health-checked */
  private getHealthCheckTargets(): HealthCheckJob[] {
    const jobs: HealthCheckJob[] = [];

    for (const entry of this.manifestEntries) {
      if (entry.enabled !== true) continue;

      const capability = selectCapability(entry);
      const fixture = selectFixture(entry);

      if (!fixture) {
        providerLogger.warn('health', `No suitable fixture for provider "${entry.name}"`);
        continue;
      }

      const valid = isValidFixtureForProviderWithFallback(fixture, entry);
      providerLogger.debug('health', `Provider "${entry.name}": capability=${capability}, fixture=${fixture.type}, valid=${valid}, supportedIds=${JSON.stringify(entry.supportedIds)}`);

      if (!valid) {
        providerLogger.warn('health', `Fixture not compatible with provider "${entry.name}"`);
        continue;
      }

      jobs.push({ provider: entry.name, capability, fixture });
    }

    providerLogger.info('health', `Health check targets: ${jobs.map(j => j.provider).join(', ')}`);
    return jobs;
  }

/** Run a single provider health check */
  private async checkProvider(job: HealthCheckJob, signal?: AbortSignal): Promise<ProviderHealthResult> {
    const { provider, capability, fixture } = job;
    const startTime = Date.now();

    try {
      // A provider whose required credentials aren't configured wasn't tested —
      // report "unknown", not "down", so the health endpoint doesn't cry wolf.
      if (capability === 'subtitle' && !this.isProviderConfigured(provider)) {
        return {
          provider,
          status: 'unknown',
          responseTimeMs: null,
          checkedAt: new Date().toISOString(),
          error: 'Not configured (missing API key) — not tested',
        };
      }

      let result: { streams?: any[]; downloads?: any[]; subtitles?: any[] } = {};

      if (capability === 'streaming') {
        if (!this.testStreamFn) throw new Error('Stream test function not registered');
        result = await this.testStreamFn(provider, fixture, signal);
        // Check if we got valid streams with URLs
        const streams = result.streams ?? [];
        const validStream = streams.find(s => s && typeof s.url === 'string' && s.url.startsWith('http'));

        if (validStream) {
          return {
            provider,
            status: 'healthy',
            responseTimeMs: Date.now() - startTime,
            checkedAt: new Date().toISOString(),
          };
        }

        // If primary fixture failed and this is an anime provider, try fallback fixture
        if (fixture.type === 'anime') {
          const fallbackResult = await this.testStreamFn(provider, ANIME_FALLBACK_FIXTURE, signal);
          const fallbackStreams = fallbackResult.streams ?? [];
          const fallbackValid = fallbackStreams.find(s => s && typeof s.url === 'string' && s.url.startsWith('http'));

          if (fallbackValid) {
            return {
              provider,
              status: 'healthy',
              responseTimeMs: Date.now() - startTime,
              checkedAt: new Date().toISOString(),
            };
          }
        }

        // No valid stream returned
        return {
          provider,
          status: 'down',
          responseTimeMs: Date.now() - startTime,
          checkedAt: new Date().toISOString(),
          error: 'No valid stream URL returned',
        };
      } else if (capability === 'downloading') {
        if (!this.testDownloadsFn) throw new Error('Download test function not registered');
        result = await this.testDownloadsFn(provider, fixture, signal);
        const downloads = result.downloads ?? [];
        const validDownload = downloads.find(d => d && typeof d.url === 'string' && d.url.startsWith('http'));

        if (validDownload) {
          return {
            provider,
            status: 'healthy',
            responseTimeMs: Date.now() - startTime,
            checkedAt: new Date().toISOString(),
          };
        }
        return {
          provider,
          status: 'down',
          responseTimeMs: Date.now() - startTime,
          checkedAt: new Date().toISOString(),
          error: 'No valid download URL returned',
        };
      } else {
        // subtitle
        if (!this.testSubtitlesFn) throw new Error('Subtitle test function not registered');
        result = await this.testSubtitlesFn(provider, fixture, signal);
        const subtitles = result.subtitles ?? [];
        // A healthy subtitle result carries a playable url (the sealed /subtitles/p
        // link for SubDL, or a direct file url for OpenSubtitles/Jimaku).
        const validSubtitle = subtitles.find(s => s && typeof s.url === 'string' && (s.url.startsWith('http') || s.url.startsWith('data:')));

        if (validSubtitle) {
          return {
            provider,
            status: 'healthy',
            responseTimeMs: Date.now() - startTime,
            checkedAt: new Date().toISOString(),
          };
        }

        // Anime subtitle providers (Jimaku) may need the fallback fixture.
        if (fixture.type === 'anime') {
          const fallbackResult = await this.testSubtitlesFn(provider, ANIME_FALLBACK_FIXTURE, signal);
          const fallbackValid = (fallbackResult.subtitles ?? []).find(s => s && typeof s.url === 'string' && (s.url.startsWith('http') || s.url.startsWith('data:')));
          if (fallbackValid) {
            return {
              provider,
              status: 'healthy',
              responseTimeMs: Date.now() - startTime,
              checkedAt: new Date().toISOString(),
            };
          }
        }

        return {
          provider,
          status: 'down',
          responseTimeMs: Date.now() - startTime,
          checkedAt: new Date().toISOString(),
          error: 'No valid subtitle URL returned',
        };
      }
    } catch (error) {
      const elapsed = Date.now() - startTime;
      const errorMsg = error instanceof Error ? error.message : String(error);

      // Classify error type
      let status: ProviderHealthStatus = 'down';
      if (errorMsg.includes('timeout') || errorMsg.includes('ETIMEDOUT') || errorMsg.includes('429') || errorMsg.includes('rate limit')) {
        status = 'degraded';
      } else if (errorMsg.includes('ECONNREFUSED') || errorMsg.includes('ENOTFOUND') || errorMsg.includes('network')) {
        status = 'degraded';
      }

      return {
        provider,
        status,
        responseTimeMs: elapsed > 30000 ? null : elapsed,
        checkedAt: new Date().toISOString(),
        error: errorMsg.slice(0, 200),
      };
    }
  }

  /** Run all health checks */
  async runHealthChecks(): Promise<void> {
    if (this.isRunning) {
      providerLogger.debug('health', 'Health check already running, skipping');
      return;
    }

    this.isRunning = true;
    const jobs = this.getHealthCheckTargets();

    providerLogger.info('health', `Starting health checks for ${jobs.length} providers`);

    const results = new Map<string, ProviderHealthResult>();

    // Run checks with a bounded concurrency so a large provider list cannot
    // overwhelm the service or hammer external providers. Each check has its own
    // timeout that aborts the underlying request via AbortController (where the
    // provider honours the signal) and always clears its timer.
    const CONCURRENCY = 5;
    const TIMEOUT_MS = this.timeoutMs; // multi-hop download chains (moviesdrive) can exceed 60s
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < jobs.length) {
        const job = jobs[cursor++];
        const result = await this.runOneCheck(job, TIMEOUT_MS);
        results.set(job.provider, result);
        if (result.status !== 'healthy') {
          providerLogger.warn('health', `${job.provider}: ${result.status} (${result.responseTimeMs}ms)${result.error ? ` - ${result.error}` : ''}`);
        }
      }
    };

    const workerCount = Math.min(CONCURRENCY, jobs.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    this.isRunning = false;
    this.lastHealthCheckAt = new Date();
    // Store results in instance map for endpoint
    for (const [name, result] of results.entries()) {
      this.results.set(name, result);
    }

    // Summary line
    let healthy = 0, degraded = 0, down = 0, unknown = 0;
    for (const result of results.values()) {
      switch (result.status) {
        case 'healthy': healthy++; break;
        case 'degraded': degraded++; break;
        case 'down': down++; break;
        default: unknown++;
      }
    }
    providerLogger.info('health', `${healthy} healthy, ${down} down, ${degraded} degraded, ${unknown} unknown`);
  }

/**
 * Runs a single health check with an abortable timeout. The AbortController is
 * threaded to the provider test function when it accepts a signal, so a timed-out
 * check stops consuming resources instead of running to completion in the
 * background. The timer is always cleared. A failure here is isolated to this job.
 */
private async runOneCheck(job: HealthCheckJob, timeoutMs: number): Promise<ProviderHealthResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<ProviderHealthResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({
        provider: job.provider,
        status: 'degraded',
        responseTimeMs: null,
        checkedAt: new Date().toISOString(),
        error: 'Health check timeout',
      });
    }, timeoutMs);
  });
  try {
    return await Promise.race([this.checkProvider(job, controller.signal), timeout]);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return {
      provider: job.provider,
      status: errorMsg.includes('timeout') ? 'degraded' : 'down',
      responseTimeMs: null,
      checkedAt: new Date().toISOString(),
      error: errorMsg.slice(0, 200),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

  /** Get current health results for the endpoint */
  getHealthSummary(): {
    status: 'healthy' | 'degraded' | 'down' | 'unknown';
    summary: { healthy: number; degraded: number; down: number; unknown: number };
    providers: Record<string, { status: ProviderHealthStatus; response_time: string | null }>;
  } {
    // Only include enabled providers from manifest
    const enabledProviders = this.manifestEntries
      .filter(e => e.enabled === true)
      .map(e => e.name);

    const providers: Record<string, { status: ProviderHealthStatus; response_time: string | null }> = {};
    let healthy = 0, degraded = 0, down = 0, unknown = 0;

    // First pass: include results from health checks
    for (const name of enabledProviders) {
      const result = this.results.get(name);
      if (!result) {
        // Provider never checked yet
        providers[name] = { status: 'unknown', response_time: null };
        unknown++;
        continue;
      }

      const responseTime = result.responseTimeMs !== null ? `${result.responseTimeMs}ms` : null;
      providers[name] = { status: result.status, response_time: responseTime };
      switch (result.status) {
        case 'healthy': healthy++; break;
        case 'degraded': degraded++; break;
        case 'down': down++; break;
      }
    }

    // Second pass: if health checks are recent and some providers are still unknown,
    // classify them based on last health check status as fallback
    if (this.lastHealthCheckAt && (Date.now() - this.lastHealthCheckAt.getTime() < 300000)) {
      for (const name of enabledProviders) {
        if (!providers[name]) continue; // Already counted

        // If provider shows unknown but was checked in last 5 minutes, it means
        // the health check didn't cover this provider's media types/capabilities
        // Re-check manifest compatibility and resurrect status if it was previously checked
        const result = this.results.get(name);
        if (result && !providers[name].response_time) {
          providers[name].status = result.status;
          if (result.status === 'healthy') healthy++;
          else if (result.status === 'degraded') degraded++;
          else if (result.status === 'down') down++;
        }
      }
    }

    // Determine overall status
    let overallStatus: 'healthy' | 'degraded' | 'down' | 'unknown';
    if (healthy + degraded + down === 0) {
      overallStatus = 'unknown';
    } else if (down === healthy + degraded + down) {
      overallStatus = 'down';
    } else if (degraded > 0 || down > 0) {
      overallStatus = 'degraded';
    } else {
      overallStatus = 'healthy';
    }

    return {
      status: overallStatus,
      summary: { healthy, degraded, down, unknown },
      providers,
    };
  }

  /** Start background scheduler */
  startScheduler(): void {
    // Run initial check immediately
    this.runHealthChecks().catch(err =>
      providerLogger.error('health', `Initial health check failed: ${String(err)}`)
    );

    // Schedule every 3 hours
    const THREE_HOURS = 3 * 60 * 60 * 1000;
    this.intervalHandle = setInterval(() => {
      this.runHealthChecks().catch(err =>
        providerLogger.error('health', `Scheduled health check failed: ${String(err)}`)
      );
    }, THREE_HOURS);

    // Prevent interval from keeping process alive
    this.intervalHandle.unref?.();

    providerLogger.info('health', 'Health check scheduler started (every 3 hours)');
  }

  /** Stop background scheduler */
  stopScheduler(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
      providerLogger.info('health', 'Health check scheduler stopped');
    }
  }
}

// Singleton instance
export const healthMonitor = new HealthMonitor();