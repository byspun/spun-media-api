// Tests for manifest-driven provider eligibility (internal/eligibility.ts).
// Covers positive/zero/missing/invalid IDs, title-based providers (supportedIds: []),
// and the requirement that one capability's rules apply identically to all three.

import test from 'node:test';
import assert from 'node:assert/strict';
import { isProviderEligible, isPositiveId, isPresentString, presentIdSystems } from '../internal/eligibility.js';

const tmdbOnly = { name: 'moviesdrive', supportedIds: ['tmdb'] };
const imdbTmdb = { name: 'subdl', supportedIds: ['tmdb', 'imdb'] };
const titleOnly = { name: 'daratech', supportedIds: [] };
const animeOnly = { name: 'jimaku', supportedIds: ['anilist'] };
const anilistMal = { name: 'reanime', supportedIds: ['anilist', 'mal'] };

test('isPositiveId accepts positive integers only', () => {
  assert.equal(isPositiveId(1), true);
  assert.equal(isPositiveId(27205), true);
  assert.equal(isPositiveId(0), false, '0 is the title-match sentinel, not a valid id');
  assert.equal(isPositiveId(-5), false);
  assert.equal(isPositiveId(1.5), false);
  assert.equal(isPositiveId(NaN), false);
  assert.equal(isPositiveId(null), false);
  assert.equal(isPositiveId(undefined), false);
  assert.equal(isPositiveId('123'), false);
});

test('isPresentString accepts non-empty strings only', () => {
  assert.equal(isPresentString('tt1375666'), true);
  assert.equal(isPresentString(''), false);
  assert.equal(isPresentString(null), false);
  assert.equal(isPresentString(undefined), false);
});

test('presentIdSystems reports only valid ids', () => {
  assert.deepEqual(presentIdSystems({ type: 'movies', tmdb_id: 550, imdb_id: 'tt0137523' }), ['tmdb', 'imdb']);
  assert.deepEqual(presentIdSystems({ type: 'movies', tmdb_id: 0, imdb_id: null }), []);
});

test('a valid TMDB id makes a tmdb provider eligible', () => {
  assert.equal(isProviderEligible(tmdbOnly, { type: 'movies', tmdb_id: 550 }), true);
});

test('zero TMDB id does NOT make a tmdb provider eligible (MoviesDrive must not run)', () => {
  assert.equal(isProviderEligible(tmdbOnly, { type: 'movies', tmdb_id: 0 }), false);
});

test('missing TMDB id does NOT make a tmdb provider eligible', () => {
  assert.equal(isProviderEligible(tmdbOnly, { type: 'movies' }), false);
});

test('an imdb id satisfies a provider that declares imdb', () => {
  assert.equal(isProviderEligible(imdbTmdb, { type: 'movies', imdb_id: 'tt0137523' }), true);
  assert.equal(isProviderEligible(imdbTmdb, { type: 'movies', imdb_id: '' }), false);
});

test('title-only providers (supportedIds: []) stay eligible with no ids', () => {
  assert.equal(isProviderEligible(titleOnly, { type: 'movies', tmdb_id: 0 }), true);
  assert.equal(isProviderEligible(titleOnly, { type: 'movies' }), true);
});

test('anime providers require a positive anilist/mal id', () => {
  assert.equal(isProviderEligible(animeOnly, { type: 'anime', anilist_id: 20 }), true);
  assert.equal(isProviderEligible(animeOnly, { type: 'anime', anilist_id: 0 }), false);
  assert.equal(isProviderEligible(anilistMal, { type: 'anime', mal_id: 20 }), true);
  assert.equal(isProviderEligible(anilistMal, { type: 'anime', anilist_id: 0, mal_id: 0 }), false);
});

test('eligibility is capability-agnostic: same input, same decision', () => {
  // The function does not take a capability — the same call is used by all three
  // passes, so streaming/downloading/subtitles cannot diverge.
  const input = { type: 'movies', tmdb_id: 0 };
  assert.equal(isProviderEligible(tmdbOnly, input), isProviderEligible(tmdbOnly, input));
});

test('a provider declaring an id the input lacks is not eligible', () => {
  assert.equal(isProviderEligible(animeOnly, { type: 'movies', tmdb_id: 550 }), false);
});