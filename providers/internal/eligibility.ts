// Shared, capability-aware provider eligibility (internal to the providers layer).
//
// The manifest's `supportedIds` is the single source of truth for which ID
// systems a provider can use. This module turns that declaration plus the
// resolved input into a boolean "may this provider run?" decision, and is used
// identically by streaming, downloading, and subtitle dispatch so one
// capability's rules can never accidentally diverge from another's.
//
// ID validity rule: a usable external ID is a POSITIVE INTEGER (tmdb/anilist/mal)
// or a non-empty string (imdb). The value 0 is the "match by title" sentinel
// produced by buildInput() for unresolved IDs — it is NOT a valid ID and must
// never satisfy an ID requirement.

/** A provider's declared capabilities, as stored on the scheduled registry entry. */
export interface EligibilityProvider {
  name: string;
  supportedIds: string[];
}

/** The subset of a provider input relevant to ID-based eligibility. */
export interface EligibilityInput {
  type: string;
  tmdb_id?: unknown;
  imdb_id?: unknown;
  anilist_id?: unknown;
  mal_id?: unknown;
}

/** A positive integer ID (tmdb/anilist/mal). 0, negatives, NaN, null, undefined are invalid. */
export function isPositiveId(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** A non-empty string ID (imdb). */
export function isPresentString(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

/** The ID systems the input actually carries valid values for. */
export function presentIdSystems(input: EligibilityInput): string[] {
  const systems: string[] = [];
  if (isPositiveId(input.tmdb_id)) systems.push('tmdb');
  if (isPresentString(input.imdb_id)) systems.push('imdb');
  if (isPositiveId(input.anilist_id)) systems.push('anilist');
  if (isPositiveId(input.mal_id)) systems.push('mal');
  return systems;
}

/**
 * Whether a provider may run for this input.
 *
 * - A provider with `supportedIds: []` is title/fuzzy-only and is eligible for
 *   any input of a media type it serves (the registry already filtered type).
 * - Otherwise the input must carry at least one valid ID system the provider
 *   declares. The sentinel 0 never counts.
 */
export function isProviderEligible(provider: EligibilityProvider, input: EligibilityInput): boolean {
  if (!provider.supportedIds.length) return true;
  const present = new Set(presentIdSystems(input));
  return provider.supportedIds.some((id) => present.has(id));
}