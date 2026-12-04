// Tests for result normalization and deduplication (internal/normalizer.ts),
// including the per-quality stream limit and anime sub/dub audio preservation.

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStreams, normalizeDownloads, limitStreamsPerQuality } from '../internal/normalizer.js';

const stream = (over: any = {}) => ({ url: 'https://x.test/a', format: 'mp4', quality: '720p', audio: 'Original', provider: 'castle', ...over });
const download = (over: any = {}) => ({ url: 'https://x.test/a', format: 'mkv', quality: '720p', size: null, filename: 'a.mkv', provider: 'moviesdrive', ...over });

test('normalizeStreams preserves the audio label', () => {
  const out = normalizeStreams([stream({ audio: 'dub' })]);
  assert.equal(out[0].audio, 'dub');
});

test('normalizeStreams defaults missing audio to Original', () => {
  const out = normalizeStreams([stream({ audio: undefined })]);
  assert.equal(out[0].audio, 'Original');
});

test('normalizeStreams deduplicates identical urls', () => {
  const out = normalizeStreams([stream(), stream()]);
  assert.equal(out.length, 1);
});

test('normalizeStreams never nests a subtitles property', () => {
  const out = normalizeStreams([stream()]);
  assert.equal('subtitles' in out[0], false);
});

test('normalizeStreams drops unsafe (non-http) urls', () => {
  const out = normalizeStreams([stream({ url: 'ftp://x.test/a' }), stream({ url: 'not-a-url' })]);
  assert.equal(out.length, 0);
});

test('limitStreamsPerQuality caps each quality at two', () => {
  const values = [
    ...Array.from({ length: 5 }, (_, i) => stream({ url: `https://x.test/720-${i}`, quality: '720p' })),
    ...Array.from({ length: 5 }, (_, i) => stream({ url: `https://x.test/1080-${i}`, quality: '1080p' })),
  ];
  const out = limitStreamsPerQuality(values);
  assert.equal(out.filter((s) => s.quality === '720p').length, 2);
  assert.equal(out.filter((s) => s.quality === '1080p').length, 2);
});

test('limitStreamsPerQuality is dynamic for unseen quality values', () => {
  const values = Array.from({ length: 6 }, (_, i) => stream({ url: `https://x.test/8k-${i}`, quality: '8k' as any }));
  const out = limitStreamsPerQuality(values);
  assert.equal(out.length, 2);
});

test('limitStreamsPerQuality deduplicates identical urls before limiting', () => {
  const values = [
    stream({ url: 'https://x.test/dup', quality: '720p' }),
    stream({ url: 'https://x.test/dup', quality: '720p' }),
    stream({ url: 'https://x.test/other', quality: '720p' }),
  ];
  const out = limitStreamsPerQuality(values);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((s) => s.url).sort(), ['https://x.test/dup', 'https://x.test/other']);
});

test('limitStreamsPerQuality balances sub and dub within a quality', () => {
  const values = [
    ...Array.from({ length: 4 }, (_, i) => stream({ url: `https://x.test/sub-${i}`, quality: '720p', audio: 'sub' })),
    ...Array.from({ length: 4 }, (_, i) => stream({ url: `https://x.test/dub-${i}`, quality: '720p', audio: 'dub' })),
  ];
  const out = limitStreamsPerQuality(values);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((s) => s.audio).sort(), ['dub', 'sub']);
});

test('limitStreamsPerQuality does not starve a quality when another is full', () => {
  const values = [
    ...Array.from({ length: 6 }, (_, i) => stream({ url: `https://x.test/1080-${i}`, quality: '1080p' })),
    stream({ url: 'https://x.test/360-0', quality: '360p' }),
  ];
  const out = limitStreamsPerQuality(values);
  assert.equal(out.filter((s) => s.quality === '360p').length, 1);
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