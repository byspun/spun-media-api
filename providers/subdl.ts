// SubDL subtitle provider (primary).
//
// SubDL is the one subtitle provider whose search results are *archives* (a zip
// per language, served from SubDL's CDN) rather than a direct playable file. We
// return the raw archive URL here; the providers layer's subtitle flow seals it
// into a /subtitles/p capability url and the proxy endpoint does the
// fetch + unzip + SRT→VTT at serve time. So this provider stays a pure search
// adapter — the proxying is a providers-layer concern, not inlined here.
//
// The other subtitle providers (OpenSubtitles, Jimaku) return direct file URLs
// and need no proxying, which is why only SubDL references get sealed.
//
// Ported from metadata/src/subtitles.ts (resolveSubtitleTracks), adapted to the
// provider contract: getSubdlSubtitles(input, config) → RawSubtitle[].

import { fetchJson } from './internal/http.js';
import { toLangCode } from './internal/subtitleLang.js';
import type { ProviderInput, RawSubtitle } from './internal/types.js';

const SUBDL_BASE = 'https://api.subdl.com/api/v1';

interface SubdlItem {
  lang?: string;
  language?: string;
  url?: string;
  full_link?: string;
  season?: number;
  episode?: number;
}

interface SubdlResponse {
  status?: boolean;
  subtitles?: SubdlItem[];
}

/** SubDL wants the imdb id without the leading "tt", or a tmdb id. */
function toArchiveUrl(item: SubdlItem): string | null {
  const candidate = item.full_link || item.url;
  if (!candidate) return null;
  try {
    if (candidate.startsWith('https://')) return new URL(candidate).toString();
    return new URL(candidate, 'https://dl.subdl.com').toString();
  } catch {
    return null;
  }
}

export async function getSubdlSubtitles(input: ProviderInput, config: unknown): Promise<RawSubtitle[]> {
  const apiKey = typeof config === 'string' ? config : '';
  if (!apiKey) return []; // dormant until SUBDL_API_KEY is configured
  // SubDL matches on imdb/tmdb ids; anime (anilist/mal only) can't be matched here.
  if (input.type === 'anime') return [];

  const params = new URLSearchParams({
    api_key: apiKey,
    languages: 'EN',
    subs_per_page: '5',
    type: input.type === 'movies' ? 'movie' : 'tv',
  });

  if (input.imdb_id) params.set('imdb_id', input.imdb_id.replace(/^tt/, ''));
  else if (input.tmdb_id) params.set('tmdb_id', String(input.tmdb_id));
  else return []; // SubDL needs an imdb or tmdb id; title-only can't be matched

  if (input.type === 'series') {
    params.set('season_number', String(input.season));
    params.set('episode_number', String(input.episode));
  }

  const data = await fetchJson<SubdlResponse>(`${SUBDL_BASE}/subtitles?${params.toString()}`);
  if (!data?.status || !Array.isArray(data.subtitles)) return [];

  const subtitles: RawSubtitle[] = [];
  for (const item of data.subtitles.slice(0, 5)) {
    const url = toArchiveUrl(item);
    if (!url) continue;
    const language = item.language || item.lang || 'English';
    subtitles.push({
      url, // raw archive; sealed into /subtitles/p by the subtitle flow
      language,
      language_code: toLangCode(language),
      format: 'srt', // SubDL archives contain SRT; the proxy converts to VTT
      provider: 'subdl',
    });
  }
  return subtitles;
}