import { uniqueBy, isSafeHttpUrl, normalizeQuality } from './utils.js';
import type { DownloadResult, RawDownload, RawStream, RawSubtitle, StreamResult, SubtitleResult } from './types.js';

const SUBTITLE_META = Symbol('provider-subtitles');
type WithSubtitleMeta = { [SUBTITLE_META]?: RawSubtitle[] };

export function attachSubtitles<T extends RawStream[] | RawDownload[]>(values: T, subtitles: RawSubtitle[]): T {
  Object.defineProperty(values, SUBTITLE_META, { value: subtitles, enumerable: false, configurable: true });
  return values;
}

export function attachedSubtitles(values: RawStream[] | RawDownload[]): RawSubtitle[] {
  return ((values as (RawStream[] | RawDownload[]) & WithSubtitleMeta)[SUBTITLE_META] ?? []);
}

/** Shape raw subtitles into the public SubtitleResult. Per-URL headers are preserved. */
export function normalizeSubtitles(values: RawSubtitle[]): SubtitleResult[] {
  return uniqueBy(
    values.filter((item) => isSafeHttpUrl(item.url) && item.language_code),
    (item) => item.language_code.toLowerCase(),
  ).map((item) => ({
    url: item.url,
    language: item.language,
    language_code: item.language_code.toLowerCase(),
    format: item.format,
    headers: item.headers ?? {},
  }));
}

/** Shape raw streams into public StreamResults, nesting any subtitles carried by the provider. */
export function normalizeStreams(values: RawStream[], subtitles: RawSubtitle[]): StreamResult[] {
  const nested = normalizeSubtitles(subtitles);
  return uniqueBy(values.filter((item) => isSafeHttpUrl(item.url)), (item) => `${item.url}:${item.quality}:${item.audio}`)
    .map((item) => ({
      url: item.url,
      audio: item.audio || 'Original',
      format: item.format,
      quality: normalizeQuality(item.quality),
      headers: item.headers ?? {},
      subtitles: nested,
    }));
}

/** Shape raw downloads into public DownloadResults. Subtitles are always [] for downloads. */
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
      subtitles: [],
    }));
}