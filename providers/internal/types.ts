// All shared provider-backend types. These are internal and are never exposed directly.

// ProviderId is auto-generated from manifest.json (see internal/get_providerIds.mjs).
// Imported for local use and re-exported so existing imports from './types.js' keep working.
import type { ProviderId } from './providerIds.js';
import type { IdSystem } from './resolver.js';
export type { ProviderId } from './providerIds.js';

export type ProviderCategory = 'movies' | 'series' | 'anime';
export type StreamFormat = 'mp4' | 'hls' | 'dash' | 'mkv' | 'embed';
export type StreamQuality = '4k' | '1080p' | '720p' | '480p' | '360p' | 'auto';

export interface RawSubtitle {
  url: string;
  language: string;
  language_code: string;
  format: 'vtt' | 'srt';
  provider: ProviderId;
  headers?: Record<string, string>;
}

export interface RawStream {
  url: string;
  format: StreamFormat;
  quality: StreamQuality;
  audio: string;
  provider: ProviderId;
  headers?: Record<string, string>;
}

export interface RawDownload {
  url: string;
  format: 'mp4' | 'mkv' | 'dash';
  quality: StreamQuality;
  audio?: string;
  size: string | null;
  filename: string | null;
  provider: ProviderId;
  season?: number;
  episode?: number;
}

export interface ProviderResult {
  streams: RawStream[];
  downloads: RawDownload[];
  subtitles: RawSubtitle[];
  error?: string;
}

export interface MovieProviderInput {
  tmdb_id: number;
  imdb_id: string | null;
  title: string;
  year: number | null;
}

export interface SeriesProviderInput {
  tmdb_id: number;
  imdb_id: string | null;
  title: string;
  year: number | null;
  season: number;
  episode: number;
}

export interface AnimeProviderInput {
  anilist_id: number;
  mal_id: number | null;
  title: string;
  episode: number;
  dub: boolean;
  /** Requested audio language (sub|dub) when specified; undefined means "both". */
  language?: 'sub' | 'dub';
}

export type ProviderInput =
  | ({ type: 'movies' } & MovieProviderInput)
  | ({ type: 'series' } & SeriesProviderInput)
  | ({ type: 'anime' } & AnimeProviderInput);

export type HealthStatus = 'healthy' | 'degraded' | 'down';

export interface ProviderHealthRecord {
  provider_id: ProviderId;
  content_type: ProviderCategory;
  status: HealthStatus;
  last_success_at: string | null;
  last_failure_at: string | null;
  consecutive_failures: number;
  last_error: string | null;
  checked_at: string;
}

export type MediaKind = 'streams' | 'downloads' | 'subtitles';

export interface SubtitleResult {
  url: string;
  language: string;
  language_code: string;
  format: 'vtt' | 'srt';
  headers: Record<string, string>;
}

export interface StreamResult {
  url: string;
  audio: string;
  format: StreamFormat;
  quality: StreamQuality;
  headers: Record<string, string>;
}

export interface DownloadResult {
  url: string;
  audio: string;
  format: 'mp4' | 'mkv' | 'dash';
  quality: StreamQuality;
  filename: string | null;
  size: string | null;
  season?: number;
  episode?: number;
  headers: Record<string, string>;
}

// One universal response envelope for every provider route. `media` selects
// which result shape `results` holds. `id`/`idSystem` echo the request (search
// routes echo the resolved id the layer landed on). `subtitles` is media-level
// metadata carried last, after `results` — never nested inside a stream.
export interface UniversalResponse {
  title: string;
  type: ProviderCategory;
  id: number | string;
  idSystem: IdSystem;
  media: MediaKind;
  results: StreamResult[] | DownloadResult[] | SubtitleResult[];
  subtitles?: SubtitleResult[];
}
