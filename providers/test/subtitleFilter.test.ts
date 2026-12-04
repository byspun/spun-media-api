// Tests for subtitle language filtering (internal/subtitleFilter.ts).

import test from 'node:test';
import assert from 'node:assert/strict';
import { filterByLanguage } from '../internal/subtitleFilter.js';

const tracks = [
  { language_code: 'ja' },
  { language_code: 'en' },
  { language_code: 'pt-BR' },
  { language_code: 'es' },
];

const codes = (out: Array<{ language_code: string }>) => out.map((t) => t.language_code);

test('no filter returns everything', () => {
  assert.deepEqual(codes(filterByLanguage(tracks, undefined)), ['ja', 'en', 'pt-BR', 'es']);
  assert.deepEqual(codes(filterByLanguage(tracks, '')), ['ja', 'en', 'pt-BR', 'es']);
});

test('audio preferences (sub/dub/both) do not filter subtitles', () => {
  for (const value of ['sub', 'dub', 'both', 'SUB', 'Dub']) {
    assert.deepEqual(codes(filterByLanguage(tracks, value)), ['ja', 'en', 'pt-BR', 'es'], `value=${value}`);
  }
});

test('a language code filters to matching tracks', () => {
  assert.deepEqual(codes(filterByLanguage(tracks, 'en')), ['en']);
  assert.deepEqual(codes(filterByLanguage(tracks, 'ja')), ['ja']);
});

test('matching is case-insensitive', () => {
  assert.deepEqual(codes(filterByLanguage(tracks, 'EN')), ['en']);
});

test('a primary subtag match satisfies a regional code (pt matches pt-BR)', () => {
  assert.deepEqual(codes(filterByLanguage(tracks, 'pt')), ['pt-BR']);
});

test('an unknown language yields no results', () => {
  assert.deepEqual(codes(filterByLanguage(tracks, 'de')), []);
});

test('a missing language_code never matches', () => {
  const withBlank = [...tracks, { language_code: '' }];
  assert.deepEqual(codes(filterByLanguage(withBlank, 'en')), ['en']);
});