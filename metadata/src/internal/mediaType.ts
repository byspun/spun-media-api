// metadata/src/internal/mediaType.ts
// Boundary mapping between the metadata domain vocabulary and upstream protocols.
//
//   Domain: 'movies' | 'series' | 'anime'   — internal + public API contract
//   TMDB:   'movie'  | 'tv'                  — wire vocabulary only
//
// Every TMDB request and response crosses this boundary exactly once. Domain
// values must never leak onto the wire, and wire values must never be stored
// as the domain type. Other upstreams (MovieBox subjectType, Kitsu subtype,
// TasteDive type, SubDL type) have their own vocabularies and are mapped at
// their own call sites.

import type { ContentType } from '../types/index.js';

/** TMDB's media-kind vocabulary. Never use these as a domain type. */
export type TmdbMediaType = 'movie' | 'tv';

/** Map a domain content type to TMDB's wire vocabulary. Anime has no TMDB kind. */
export function toTmdbMediaType(type: ContentType): TmdbMediaType {
  switch (type) {
    case 'movies': return 'movie';
    case 'series': return 'tv';
    case 'anime':
      throw new Error('Anime is resolved through AniList, not TMDB');
  }
}

/** Map a TMDB wire value back to the domain type. Returns null for non-title kinds. */
export function fromTmdbMediaType(wire: string): ContentType | null {
  switch (wire) {
    case 'movie': return 'movies';
    case 'tv':    return 'series';
    default:      return null;
  }
}

/** Narrow arbitrary input (query params, route segments) to a domain content type. */
export function isContentType(value: string): value is ContentType {
  return value === 'movies' || value === 'series' || value === 'anime';
}