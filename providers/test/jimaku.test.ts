// Tests for Jimaku's filename language detection (providers/jimaku.ts).
//
// Jimaku returns release-style filenames whose language markers vary wildly
// (".ja[cc]", "ja-en", "[en]", "_en"). The provider must find English tracks,
// including bilingual ja-en files, instead of defaulting everything to Japanese.

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileLanguages } from '../jimaku.js';

test('detects a plain Japanese marker', () => {
  assert.deepEqual(fileLanguages('Show.S01E01.ja.srt'), ['ja']);
  assert.deepEqual(fileLanguages('Show.S01E01.JPN.srt'), ['ja']);
});

test('detects English markers in several delimiter styles', () => {
  assert.deepEqual(fileLanguages('Show.S01E01.en.srt'), ['en']);
  assert.deepEqual(fileLanguages('Show.S01E01.eng.vtt'), ['en']);
  assert.deepEqual(fileLanguages('[en] Show - 01.srt'), ['en']);
  assert.deepEqual(fileLanguages('Show_S01E01_en.srt'), ['en']);
});

test('a bracketed marker after a dot is detected (ja[cc])', () => {
  // Regression: the old delimiter list omitted "[", so "...ja[cc].srt" matched
  // nothing and silently fell back to Japanese.
  assert.deepEqual(
    fileLanguages('DEATH.NOTE.-デスノート-.S01E01.WEBRip.Netflix.ja[cc].srt'),
    ['ja'],
  );
});

test('a bilingual ja-en file yields both languages, Japanese first', () => {
  assert.deepEqual(fileLanguages('Death.Note.S01E01.720p.BluRay.x264-TSR.ja-en.ass'), ['ja', 'en']);
});

test('a file with no marker yields no languages (caller defaults to ja)', () => {
  assert.deepEqual(fileLanguages('DEATH NOTE - 01 [Re-Timed for Netflix(US)].srt'), []);
  assert.deepEqual(fileLanguages('[DB]Death Note _-_01_(Dual Audio).ass'), []);
});

test('language tags embedded inside words are not matched', () => {
  // "English"/"Japanese" are not short codes; "en" inside a word must not match.
  assert.deepEqual(fileLanguages('Some.Show.S01E01.English.srt'), []);
  assert.deepEqual(fileLanguages('Japanese.Drama.01.ass'), []);
});