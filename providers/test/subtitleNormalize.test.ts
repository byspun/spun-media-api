// Tests for the centralised subtitle pipeline (internal/subtitleNormalize.ts):
// canonical language names, messy-label handling, dedup, and the per-language cap.

import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalLanguage, normalizeSubtitleTracks, MAX_SUBTITLES_PER_LANGUAGE } from '../internal/subtitleNormalize.js';

const track = (over: any = {}) => ({ url: 'https://x.test/a.srt', language: 'English', language_code: 'en', format: 'srt', provider: 'subdl', ...over });
const codes = (out: Array<{ language_code: string }>) => out.map((t) => t.language_code);

test('canonical names for the contract languages', () => {
  const cases: Array<[string, string]> = [
    ['en', 'English'], ['ja', 'Japanese'], ['fr', 'French'], ['es', 'Spanish'],
    ['de', 'German'], ['ko', 'Korean'], ['zh', 'Chinese'],
  ];
  for (const [code, name] of cases) {
    const { name: got } = canonicalLanguage(code, '');
    assert.equal(got, name, `code=${code}`);
  }
});

test('three-letter codes collapse to two-letter', () => {
  assert.equal(canonicalLanguage('eng', '').code, 'en');
  assert.equal(canonicalLanguage('jpn', '').code, 'ja');
});

test('regional variants keep their primary subtag (pt-BR → pt)', () => {
  const { code, name } = canonicalLanguage('pt-BR', '');
  assert.equal(code, 'pt');
  assert.equal(name, 'Portuguese');
});

test('a valid code wins over a messy provider label', () => {
  const { code, name } = canonicalLanguage('en', 'Subtitles • English');
  assert.equal(code, 'en');
  assert.equal(name, 'English');
});

test('messy provider labels never leak into the display name', () => {
  const out = normalizeSubtitleTracks([track({ language: 'English Subtitles', language_code: 'en' })]);
  assert.equal(out[0].language, 'English');
  const out2 = normalizeSubtitleTracks([track({ language: 'EN - English', language_code: 'en' })]);
  assert.equal(out2[0].language, 'English');
});

test('a missing code falls back to detection from the label', () => {
  const { code, name } = canonicalLanguage('', 'French Subtitles');
  assert.equal(code, 'fr');
  assert.equal(name, 'French');
});

test('an invalid code falls back to the label', () => {
  const { code } = canonicalLanguage('zzz-not-real', 'German');
  assert.equal(code, 'de');
});

test('an unknown language is dropped, not invented', () => {
  const out = normalizeSubtitleTracks([track({ language: 'Klingon', language_code: '' })]);
  assert.equal(out.length, 0);
});

test('duplicate tracks (same url+lang+format) collapse to one', () => {
  const out = normalizeSubtitleTracks([track(), track()]);
  assert.equal(out.length, 1);
});

test('two genuinely different tracks in one language both survive', () => {
  const out = normalizeSubtitleTracks([
    track({ url: 'https://x.test/one.srt' }),
    track({ url: 'https://x.test/two.srt' }),
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(codes(out), ['en', 'en']);
});

test('at most MAX_SUBTITLES_PER_LANGUAGE tracks are returned per language', () => {
  const values = Array.from({ length: 5 }, (_, i) => track({ url: `https://x.test/${i}.srt` }));
  const out = normalizeSubtitleTracks(values);
  assert.equal(out.length, MAX_SUBTITLES_PER_LANGUAGE);
});

test('regional variants of one language share the cap (pt, pt-BR)', () => {
  const out = normalizeSubtitleTracks([
    track({ url: 'https://x.test/a.srt', language_code: 'pt' }),
    track({ url: 'https://x.test/b.srt', language_code: 'pt-BR' }),
    track({ url: 'https://x.test/c.srt', language_code: 'pt' }),
  ]);
  assert.equal(out.length, 2);
  assert.ok(out.every((t) => t.language_code === 'pt'));
});

test('unsafe urls are dropped', () => {
  const out = normalizeSubtitleTracks([track({ url: 'javascript:alert(1)' })]);
  assert.equal(out.length, 0);
});

test('headers default to an empty object and format is preserved', () => {
  const out = normalizeSubtitleTracks([track({ format: 'vtt' })]);
  assert.deepEqual(out[0].headers, {});
  assert.equal(out[0].format, 'vtt');
});