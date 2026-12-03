// Tests for result normalization and deduplication (internal/normalizer.ts),
// including anime sub/dub audio preservation on downloads.

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStreams, normalizeDownloads, normalizeSubtitles } from '../internal/normalizer.js';

const stream = (over: any = {}) => ({ url: 'https://x.test/a', format: 'mp4', quality: '720p', audio: 'Original', provider: 'castle', ...over });
const download = (over: any = {}) => ({ url: 'https://x.test/a', format: 'mkv', quality: '720p', size: null, filename: 'a.mkv', provider: 'moviesdrive', ...over });

test('normalizeStreams preserves the audio label', () => {
  const out = normalizeStreams([stream({ audio: 'dub' })], []);
  assert.equal(out[0].audio, 'dub');
});

test('normalizeStreams defaults missing audio to Original', () => {
  const out = normalizeStreams([stream({ audio: undefined })], []);
  assert.equal(out[0].audio, 'Original');
});

test('normalizeStreams deduplicates identical url+quality+audio', () => {
  const out = normalizeStreams([stream(), stream()], []);
  assert.equal(out.length, 1);
});

test('normalizeStreams keeps distinct audio tracks separate', () => {
  const out = normalizeStreams([stream({ audio: 'sub' }), stream({ audio: 'dub' })], []);
  assert.equal(out.length, 2);
});

test('normalizeStreams drops unsafe (non-http) urls', () => {
  const out = normalizeStreams([stream({ url: 'ftp://x.test/a' }), stream({ url: 'not-a-url' })], []);
  assert.equal(out.length, 0);
});

test('normalizeDownloads preserves sub vs dub audio labels', () => {
  const out = normalizeDownloads([download({ audio: 'sub' }), download({ audio: 'dub' })]);
  assert.deepEqual(out.map((d) => d.audio), ['sub', 'dub']);
});

test('normalizeDownloads defaults missing audio to Original', () => {
  const out = normalizeDownloads([download({ audio: undefined })]);
  assert.equal(out[0].audio, 'Original');
});

test('normalizeDownloads deduplicates identical url+quality+audio+filename', () => {
  const out = normalizeDownloads([download(), download()]);
  assert.equal(out.length, 1);
});

test('normalizeDownloads keeps same file across audio tracks', () => {
  const out = normalizeDownloads([download({ audio: 'sub' }), download({ audio: 'dub' })]);
  assert.equal(out.length, 2);
});

test('normalizeSubtitles lowercases language_code and dedups by language', () => {
  const subs = [
    { url: 'https://x.test/a.srt', language: 'English', language_code: 'EN', format: 'srt', provider: 'subdl' },
    { url: 'https://x.test/b.srt', language: 'English 2', language_code: 'en', format: 'srt', provider: 'subdl' },
  ];
  const out = normalizeSubtitles(subs as any);
  assert.equal(out.length, 1);
  assert.equal(out[0].language_code, 'en');
});

test('normalizeSubtitles drops entries without a language_code or with unsafe url', () => {
  const subs = [
    { url: 'https://x.test/a.srt', language: 'X', language_code: '', format: 'srt', provider: 'subdl' },
    { url: 'javascript:alert(1)', language: 'Y', language_code: 'y', format: 'srt', provider: 'subdl' },
  ];
  assert.equal(normalizeSubtitles(subs as any).length, 0);
});