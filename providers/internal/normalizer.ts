import { uniqueBy, isSafeHttpUrl, normalizeQuality } from './utils.js';
import type { DownloadResult, RawDownload, RawStream, RawSubtitle, StreamResult, SubtitleResult } from './types.js';
import { normalizeSubtitleTracks, type SubtitleTrack } from './subtitleNormalize.js';

const SUBTITLE_META = Symbol('provider-subtitles');
type WithSubtitleMeta = { [SUBTITLE_META]?: RawSubtitle[] };

export function attachSubtitles<T extends RawStream[] | RawDownload[]>(values: T, subtitles: RawSubtitle[]): T {
  Object.defineProperty(values, SUBTITLE_META, { value: subtitles, enumerable: false, configurable: true });
  return values;
}

export function attachedSubtitles(values: RawStream[] | RawDownload[]): RawSubtitle[] {
  return ((values as (RawStream[] | RawDownload[]) & WithSubtitleMeta)[SUBTITLE_META] ?? []);
}

/** Policy: at most this many stream results are returned per normalised quality. */
export const MAX_STREAMS_PER_QUALITY = 2;

/**
 * Normalise subtitles through the shared, canonical pipeline (internal/
 * subtitleNormalize.ts). Both streaming-attached and dedicated subtitle results
 * use this, so language names and per-language limits are identical everywhere.
 */
export function normalizeSubtitles(values: RawSubtitle[]): SubtitleResult[] {
  return normalizeSubtitleTracks(values as SubtitleTrack[]);
}

/**
 * Shape raw streams into public StreamResults. Subtitles are media-level and are
 * lifted to the response envelope by the dispatcher, never nested per stream.
 */
export function normalizeStreams(values: RawStream[]): StreamResult[] {
  return uniqueBy(values.filter((item) => isSafeHttpUrl(item.url)), (item) => item.url)
    .map((item) => ({
      url: item.url,
      audio: item.audio || 'Original',
      format: item.format,
      quality: normalizeQuality(item.quality),
      headers: item.headers ?? {},
    }));
}

/**
 * Enforce MAX_STREAMS_PER_QUALITY across the combined results of all providers.
 *
 * - Duplicate urls are collapsed first (quality/audio may differ on the same url).
 * - Results are grouped by their *normalised* quality, so the limit is dynamic:
 *   no quality value is hardcoded, and an unseen quality is handled like any
 *   other.
 * - Within a quality, audio variants (e.g. anime sub/dub) are balanced round-robin
 *   so one audio category can't consume every slot and starve the other.
 */
export function limitStreamsPerQuality(values: RawStream[], max = MAX_STREAMS_PER_QUALITY): RawStream[] {
  const deduped = uniqueBy(values.filter((item) => isSafeHttpUrl(item.url)), (item) => item.url);

  const groups = new Map<string, RawStream[]>();
  for (const item of deduped) {
    const quality = normalizeQuality(item.quality);
    const group = groups.get(quality);
    if (group) group.push(item);
    else groups.set(quality, [item]);
  }

  const out: RawStream[] = [];
  for (const group of groups.values()) {
    // Bucket by audio label, preserving first-seen order within each bucket.
    const byAudio = new Map<string, RawStream[]>();
    for (const item of group) {
      const audio = item.audio || 'Original';
      const bucket = byAudio.get(audio);
      if (bucket) bucket.push(item);
      else byAudio.set(audio, [item]);
    }
    // Round-robin across audio buckets so sub and dub share the available slots.
    const buckets = [...byAudio.values()];
    let emitted = 0;
    for (let round = 0; emitted < max && round < Math.max(...buckets.map((b) => b.length), 0); round++) {
      for (const bucket of buckets) {
        if (emitted >= max) break;
        const next = bucket[round];
        if (next) {
          out.push(next);
          emitted++;
        }
      }
    }
  }
  return out;
}

/** Shape raw downloads into public DownloadResults. Subtitles are media-level. */
export function normalizeDownloads(values: RawDownload[]): DownloadResult[] {
  return uniqueBy(values.filter((item) => isSafeHttpUrl(item.url)), (item) => `${item.url}:${item.quality}:${item.audio ?? ''}:${item.filename ?? ''}`)
    .map((item) => ({
      url: item.url,
      audio: item.audio || 'Original',
      format: item.format,
      quality: normalizeQuality(item.quality),
      filename: item.filename,
      size: item.size,
      ...(item.season != null ? { season: item.season } : {}),
      ...(item.episode != null ? { episode: item.episode } : {}),
      headers: {},
    }));
}