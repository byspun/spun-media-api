// ID → title/year resolution for the providers layer.
//
// The new REST endpoints identify content by (type, idSystem, id). Several
// providers (anikoto, daratech) match on title alone, and others (castle,
// cinejoy) score title + year alongside the ID, so the layer must be able to
// turn an ID into a human title + year before dispatching to providers. This
// keeps the caller (metadata) free of provider-specific matching details.
//
// All inputs from the request are untrusted; nothing upstream is executed.

import { getAniListMedia } from './http.js';

export type IdSystem = 'tmdb' | 'imdb' | 'anilist' | 'mal';
export type ResolveMediaType = 'movies' | 'series' | 'anime';

export interface ResolvedTitle {
  title: string;
  year: number | null;
  /** Canonical tmdb_id when the lookup yielded one (imdb → tmdb). */
  tmdb_id: number | null;
  imdb_id: string | null;
  /** Canonical anilist_id when the lookup yielded one (mal → anilist). */
  anilist_id: number | null;
  mal_id: number | null;
}

const TMDB_BASE = 'https://api.themoviedb.org/3';

/** Maps our media type to TMDB's own API path segment ("movie"/"tv") — upstream vocabulary, not ours. */
function tmdbSegment(type: ResolveMediaType): 'movie' | 'tv' {
  return type === 'series' ? 'tv' : 'movie';
}

async function tmdbJson(path: string, apiKey: string): Promise<any | null> {
  if (!apiKey) return null;
  try {
    const res = await fetch(`${TMDB_BASE}/${path}${path.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(apiKey)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    return await res.json() as any;
  } catch {
    return null;
  }
}

/** imdb id (tt...) → TMDB movie/tv lookup via /find. */
async function findByImdb(imdbId: string, type: ResolveMediaType, apiKey: string): Promise<any | null> {
  const externalSource = type === 'anime' ? 'tv' : tmdbSegment(type);
  return tmdbJson(`find/${encodeURIComponent(imdbId)}?external_source=imdb_id`, apiKey);
}

function yearOf(value: unknown): number | null {
  const match = String(value ?? '').match(/(\d{4})/);
  return match ? Number(match[1]) : null;
}

/**
 * Resolve a (type, idSystem, id) triple into a title + canonical ids.
 * Returns null when the upstream lookup fails or yields no usable title.
 */
export async function resolveTitle(
  type: ResolveMediaType,
  idSystem: IdSystem,
  id: string,
  tmdbApiKey: string,
): Promise<ResolvedTitle | null> {
  // ── Anime: anilist + mal both resolve through AniList (mal via idMal). ──
  if (type === 'anime') {
    let anilistId: number | null = null;
    let malId: number | null = null;

    if (idSystem === 'anilist') {
      anilistId = Number(id);
    } else if (idSystem === 'mal') {
      malId = Number(id);
    } else {
      return null; // tmdb/imdb are not valid for anime
    }
    if (!Number.isFinite(anilistId ?? NaN) && !Number.isFinite(malId ?? NaN)) return null;

    // AniList accepts either its own id or a MAL id lookup; query by whichever we have.
    const media = anilistId != null
      ? await getAniListMedia(anilistId)
      : await getAniListMediaByMal(malId as number);
    if (!media) return null;

    const resolvedAnilist = Number(media.id) || anilistId;
    const resolvedMal = Number(media.idMal) || malId;
    const title = String(media.title?.english ?? media.title?.romaji ?? media.title?.native ?? '').trim();
    if (!title) return null;
    return {
      title,
      year: yearOf(media.seasonYear ?? media.startDate?.year),
      tmdb_id: null,
      imdb_id: null,
      anilist_id: Number.isFinite(resolvedAnilist ?? NaN) ? resolvedAnilist : null,
      mal_id: Number.isFinite(resolvedMal ?? NaN) ? resolvedMal : null,
    };
  }

  // ── Movies / series: tmdb + imdb (imdb translated to tmdb). ──
  let tmdbId: number | null = null;
  let imdbId: string | null = null;

  if (idSystem === 'tmdb') {
    tmdbId = Number(id);
  } else if (idSystem === 'imdb') {
    imdbId = String(id);
    const found = await findByImdb(imdbId, type, tmdbApiKey);
    const results = found?.movie_results ?? found?.tv_results ?? [];
    const hit = Array.isArray(results) ? results[0] : null;
    tmdbId = hit ? Number(hit.id) : null;
    if (tmdbId == null) return null;
  } else {
    return null; // anilist/mal are not valid for movies/series
  }

  const detail = await tmdbJson(`${tmdbSegment(type)}/${tmdbId}`, tmdbApiKey);
  if (!detail) return null;

  const title = String(detail.title ?? detail.name ?? detail.original_title ?? detail.original_name ?? '').trim();
  if (!title) return null;
  const year = yearOf(detail.release_date ?? detail.first_air_date);
  imdbId = detail.imdb_id ?? imdbId;

  return { title, year, tmdb_id: tmdbId, imdb_id: imdbId, anilist_id: null, mal_id: null };
}

// AniList lookup by MAL id. getAniListMedia queries by AniList id only, so we
// issue a direct GraphQL query for the MAL case.
async function getAniListMediaByMal(malId: number): Promise<any | null> {
  try {
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        query: 'query($id:Int){Media(idMal:$id,type:ANIME){id idMal seasonYear startDate{year} title{english romaji native}}}',
        variables: { id: malId },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const payload = await res.json() as any;
    return payload?.data?.Media ?? null;
  } catch {
    return null;
  }
}