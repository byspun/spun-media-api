// Self-contained reference for the providers layer's public HTTP surface,
// served at GET /.
//
// The purpose is that someone visiting the base URL can see what the service
// does, which endpoints exist, and what query parameters each accepts, without
// external documentation. It is assembled once at startup from static data and
// returned as-is: it never resolves a provider, runs a health check, or touches
// the network.
//
// Everything here mirrors the live implementation:
//   - the routes are the ones registered by registerCapability() in index.ts
//   - mediaTypes is the manifest's own media-type vocabulary
//   - the per-type idSystems matrix mirrors internal/resolver.ts, where anime
//     resolves through anilist|mal and movies/series through tmdb|imdb
//   - the query parameters are the ones the handlers actually read
//
// Provider identities, priorities, module paths and configuration keys are
// deliberately absent — they are internal and not part of the public API.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VALID_MANIFEST_TYPES } from './manifest.js';

/** Distinguishes this layer from the consumer-facing Spün Media API. */
export const API_NAME = 'Spün Media API - Providers Layer';

/**
 * Reads "version" from providers/package.json so the reference reports the
 * deployed version rather than a hand-maintained copy. Walks up from this
 * module's own location, which lands on providers/package.json from both the
 * source layout (internal/ -> providers/) and the compiled one
 * (dist/providers/internal/ -> providers/). Returns 'unknown' rather than
 * throwing — the reference must never stop the service from serving.
 */
export function readApiVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth++) {
    try {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: unknown };
        if (typeof parsed.version === 'string' && parsed.version) return parsed.version;
      }
    } catch {
      // unreadable/invalid candidate: keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'unknown';
}

// ── Query parameter declarations, shared across the routes that accept them ──
//
// Keys carry a leading "?" to read as "the part you append to the URL".
// Presence of `required: true` marks the only required parameter in the public
// surface; everything else is optional. `appliesTo` narrows a parameter to the
// media types where the handler actually uses it — its absence means the
// parameter applies to every media type.

/** Audio preference for streams/downloads; only anime reads it (sub/dub). */
const AUDIO_PARAM = {
  '?language': { values: ['sub', 'dub'], default: 'both', appliesTo: ['anime'] },
};

/** Subtitle language filter; matches on the primary subtag (e.g. pt satisfies pt-BR). */
const SUBTITLE_LANGUAGE_PARAM = {
  '?language': { type: 'string' },
};

/** Position within a season: season is series-only, episode is series or anime. */
const EPISODE_PARAMS = {
  '?season': { type: 'integer', default: 1, appliesTo: ['series'] },
  '?episode': { type: 'integer', default: 1, appliesTo: ['series', 'anime'] },
};

/** Title lookup parameters accepted by every /search route. */
const SEARCH_PARAMS = {
  '?title': { type: 'string', required: true },
  '?year': { type: 'integer' },
  '?tmdb_id': { type: 'integer' },
  '?imdb_id': { type: 'string' },
  '?anilist_id': { type: 'integer' },
  '?mal_id': { type: 'integer' },
};

/** The reference object returned by GET /. */
export function buildApiReference() {
  return {
    name: API_NAME,
    version: readApiVersion(),
    description: 'Resolves streams, downloads, and subtitles for movies, series, and anime.',
    mediaTypes: [...VALID_MANIFEST_TYPES],
    idSystems: {
      movies: ['tmdb', 'imdb'],
      series: ['tmdb', 'imdb'],
      anime: ['anilist', 'mal'],
    },
    endpoints: [
      { method: 'GET', path: '/health' },
      {
        method: 'GET',
        path: '/stream/{type}/{idSystem}/{id}',
        params: { ...AUDIO_PARAM, ...EPISODE_PARAMS },
      },
      {
        method: 'GET',
        path: '/stream/{type}/search',
        params: { ...SEARCH_PARAMS, ...EPISODE_PARAMS, ...AUDIO_PARAM },
      },
      {
        method: 'GET',
        path: '/download/{type}/{idSystem}/{id}',
        params: { ...AUDIO_PARAM, ...EPISODE_PARAMS },
      },
      {
        method: 'GET',
        path: '/download/{type}/search',
        params: { ...SEARCH_PARAMS, ...EPISODE_PARAMS, ...AUDIO_PARAM },
      },
      {
        method: 'GET',
        path: '/subtitles/{type}/{idSystem}/{id}',
        params: { ...SUBTITLE_LANGUAGE_PARAM, ...EPISODE_PARAMS },
      },
      {
        method: 'GET',
        path: '/subtitles/{type}/search',
        params: { ...SEARCH_PARAMS, ...EPISODE_PARAMS, ...SUBTITLE_LANGUAGE_PARAM },
      },
    ],
  };
}