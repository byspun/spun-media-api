// OpenSubtitles subtitle provider.
//
// Search yields file_id handles; the actual file is a direct .srt/.vtt obtained
// from the /download endpoint (which returns a short-lived { link }). Unlike
// SubDL there is no archive to unzip, so we resolve the direct file URL at search
// time and export it as-is — no proxying, empty headers.
//
// Ported from ultrasrc/src/subtitles/opensubtitles.ts, adapted to the provider
// contract: getOpensubtitlesSubtitles(input, config) → RawSubtitle[].

import { fetchJson } from './internal/http.js';
import { toLangCode } from './internal/subtitleLang.js';
import type { ProviderInput, RawSubtitle } from './internal/types.js';

const OS_API = 'https://api.opensubtitles.com/api/v1';

interface OsFile {
  file_id?: number;
  file_name?: string;
}

interface OsAttributes {
  language?: string;
  files?: OsFile[];
  download_count?: number;
  release?: string;
}

interface OsItem {
  attributes?: OsAttributes;
}

interface OsResponse {
  data?: OsItem[];
}

interface OsDownloadResponse {
  link?: string;
}

function osHeaders(apiKey: string): Record<string, string> {
  return {
    'Api-Key': apiKey,
    'User-Agent': 'SpunMediaProviders/1.0',
    Accept: 'application/json',
  };
}

function formatOf(fileName: string | undefined): 'vtt' | 'srt' {
  return /\.vtt$/i.test(fileName ?? '') ? 'vtt' : 'srt';
}

/** Resolve a file_id to its direct (short-lived) download link. */
async function downloadLink(fileId: number, apiKey: string): Promise<string | null> {
  const data = await fetchJson<OsDownloadResponse>(`${OS_API}/download`, {
    method: 'POST',
    headers: { ...osHeaders(apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: fileId }),
  });
  if (!data?.link) return null;
  try {
    if (new URL(data.link).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return data.link;
}

export async function getOpensubtitlesSubtitles(input: ProviderInput, config: unknown): Promise<RawSubtitle[]> {
  const apiKey = typeof config === 'string' ? config : '';
  if (!apiKey) return []; // dormant until OPENSUBTITLES_API_KEY is configured
  // OpenSubtitles matches on tmdb/imdb ids only; anime uses anilist/mal.
  if (input.type === 'anime') return [];

  const hasTmdb = Number.isFinite(input.tmdb_id) && (input.tmdb_id as number) > 0;
  const hasImdb = typeof input.imdb_id === 'string' && input.imdb_id.length > 0;
  if (!hasTmdb && !hasImdb) return [];

  const url = new URL(`${OS_API}/subtitles`);
  if (input.type === 'series') {
    if (hasTmdb) url.searchParams.set('parent_tmdb_id', String(input.tmdb_id));
    else url.searchParams.set('parent_imdb_id', String(input.imdb_id).replace(/^tt/, ''));
    url.searchParams.set('season_number', String(input.season));
    url.searchParams.set('episode_number', String(input.episode));
  } else if (hasTmdb) {
    url.searchParams.set('tmdb_id', String(input.tmdb_id));
  } else {
    url.searchParams.set('imdb_id', String(input.imdb_id).replace(/^tt/, ''));
  }
  url.searchParams.set('languages', 'en');

  const data = await fetchJson<OsResponse>(url.toString(), { headers: osHeaders(apiKey) });
  if (!Array.isArray(data?.data)) return [];

  const subtitles: RawSubtitle[] = [];
  for (const item of data.data) {
    const attr = item.attributes ?? {};
    const file = attr.files?.[0];
    if (!file?.file_id) continue;
    const link = await downloadLink(file.file_id, apiKey);
    if (!link) continue;
    const language = attr.language || 'English';
    subtitles.push({
      url: link,
      language,
      language_code: toLangCode(language),
      format: formatOf(file.file_name),
      provider: 'opensubtitles',
    });
    if (subtitles.length >= 8) break;
  }
  return subtitles;
}