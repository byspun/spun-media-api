// Tests that media-level subtitles flow through the DOWNLOAD path exactly like
// streams: attached subtitles are lifted to the top-level envelope (never nested
// per download), normalised through the shared pipeline, capped per language,
// and omitted when empty. Uses the real normaliser + attachedSubtitles reader.

import test from 'node:test';
import assert from 'node:assert/strict';
import { attachSubtitles, attachedSubtitles, normalizeDownloads, normalizeSubtitles } from '../internal/normalizer.js';
import type { RawDownload, RawSubtitle } from '../internal/types.js';

const download = (over: Partial<RawDownload> = {}): RawDownload => ({
  url: 'https://x.test/a.mkv',
  format: 'mkv',
  quality: '720p',
  size: null,
  filename: 'a.mkv',
  provider: 'daratech',
  ...over,
});

const sub = (over: Partial<RawSubtitle> = {}): RawSubtitle => ({
  url: 'https://x.test/a.srt',
  language: 'English',
  language_code: 'en',
  format: 'srt',
  provider: 'daratech',
  ...over,
});

/** Mirror of the envelope() field-order contract for downloads. */
function envelope(title: string, results: unknown[], subtitles?: unknown[]) {
  return {
    title,
    type: 'movies',
    id: 550,
    idSystem: 'tmdb',
    media: 'downloads',
    results,
    ...(subtitles && subtitles.length ? { subtitles } : {}),
  };
}

test('download results never carry a nested subtitles property', () => {
  const results = normalizeDownloads([download()]);
  assert.equal('subtitles' in results[0], false);
});

test('attached download subtitles are lifted to the top-level envelope, after results', () => {
  const downloads = attachSubtitles([download()], [sub()]);
  const subtitles = normalizeSubtitles(attachedSubtitles(downloads));
  const body = envelope('X', normalizeDownloads(downloads), subtitles) as Record<string, unknown>;
  assert.equal((body.results as unknown[]).length, 1);
  assert.equal((body.subtitles as unknown[]).length, 1);
  assert.equal((body.subtitles as Array<{ language: string }>)[0].language, 'English');
  assert.ok(Object.keys(body).indexOf('subtitles') > Object.keys(body).indexOf('results'));
});

test('download envelope omits subtitles when none are attached', () => {
  const downloads = [download()];
  const body = envelope('X', normalizeDownloads(downloads), normalizeSubtitles(attachedSubtitles(downloads)));
  assert.equal('subtitles' in body, false);
});

test('download subtitles go through the same per-language cap', () => {
  const subs = [
    sub({ url: 'https://x.test/1.srt' }),
    sub({ url: 'https://x.test/2.srt' }),
    sub({ url: 'https://x.test/3.srt' }),
  ];
  const downloads = attachSubtitles([download()], subs);
  const normalized = normalizeSubtitles(attachedSubtitles(downloads));
  assert.equal(normalized.length, 2);
});

test('messy provider labels on downloads are canonicalised', () => {
  const downloads = attachSubtitles([download()], [sub({ language: 'English Subtitles' })]);
  const normalized = normalizeSubtitles(attachedSubtitles(downloads));
  assert.equal(normalized[0].language, 'English');
  assert.equal(normalized[0].language_code, 'en');
});