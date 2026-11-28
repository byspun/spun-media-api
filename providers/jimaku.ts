// Jimaku subtitle provider (anime — Japanese and bilingual).
//
// Jimaku serves direct .srt/.vtt/.ass files over HTTPS, so the proxy can fetch a
// track straight from its URL — no resolve handle needed.
//
// Ported from ultrasrc/src/subtitles/jimaku.ts, adapted to the provider contract:
// getJimakuSubtitles(input, config) → RawSubtitle[]. The provider input carries
// anilist_id / mal_id / title / episode (no tmdb for anime), so we search by
// anilist id first, then by title.

import { fetchJson } from './internal/http.js';
import { toLangCode } from './internal/subtitleLang.js';
import type { ProviderInput, RawSubtitle } from './internal/types.js';

const JIMAKU_API = 'https://jimaku.cc/api';
const PLAYABLE = /\.(srt|vtt|ass|ssa)$/i;

interface JimakuEntry {
  id: number;
  anilist_id?: number;
  name?: string;
  english_name?: string;
  japanese_name?: string;
}

interface JimakuFile {
  name?: string;
  url?: string;
}

function normalize(value: string | undefined | null): string {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function exactTitle(entry: JimakuEntry, title: string): boolean {
  const wanted = normalize(title);
  return wanted !== '' && [entry.name, entry.english_name, entry.japanese_name].some((v) => normalize(v) === wanted);
}

/** Jimaku filenames carry a ja/ja-JP or en/en-US marker; default to Japanese. */
function fileLanguage(name: string | undefined): string {
  const match = /(?:^|[._\s\[(-])(ja|jpn|en|eng)(?=$|[._\s\])-])/i.exec(name || '');
  return match && /^en/i.test(match[1]) ? 'en' : 'ja';
}

function formatOf(name: string): 'vtt' | 'srt' {
  return /\.vtt$/i.test(name) ? 'vtt' : 'srt';
}

export async function getJimakuSubtitles(input: ProviderInput, config: unknown): Promise<RawSubtitle[]> {
  const apiKey = typeof config === 'string' ? config : '';
  if (!apiKey) return []; // dormant until JIMAKU_API_KEY is configured
  if (input.type !== 'anime') return []; // Jimaku is anime-only

  const headers = { Authorization: apiKey, Accept: 'application/json' };

  // 1. Find the entry: by anilist id, then mal id, then exact title.
  const searchUrl = new URL(`${JIMAKU_API}/entries/search`);
  searchUrl.searchParams.set('anime', 'true');
  if (input.anilist_id) searchUrl.searchParams.set('anilist_id', String(input.anilist_id));
  else searchUrl.searchParams.set('query', input.title);

  let entries = await fetchJson<JimakuEntry[]>(searchUrl.toString(), { headers });
  if (!Array.isArray(entries) || entries.length === 0) {
    // Fall back to a title query when the id search found nothing.
    const byTitle = new URL(`${JIMAKU_API}/entries/search`);
    byTitle.searchParams.set('query', input.title);
    byTitle.searchParams.set('anime', 'true');
    entries = await fetchJson<JimakuEntry[]>(byTitle.toString(), { headers });
  }
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const entry = entries.find((item) =>
    input.anilist_id
      ? Number(item.anilist_id) === Number(input.anilist_id)
      : exactTitle(item, input.title),
  );
  if (!entry) return [];

  // 2. List the entry's files, optionally filtered to the requested episode.
  const filesUrl = new URL(`${JIMAKU_API}/entries/${entry.id}/files`);
  filesUrl.searchParams.set('episode', String(input.episode));

  const files = await fetchJson<JimakuFile[]>(filesUrl.toString(), { headers });
  if (!Array.isArray(files)) return [];

  const subtitles: RawSubtitle[] = [];
  for (const file of files) {
    const name = file.name || '';
    if (!PLAYABLE.test(name) || !/^https:\/\//i.test(file.url || '')) continue;
    // Keep only files whose embedded SxxExx matches the requested episode.
    const namedEpisode = /\bS(\d{1,2})E(\d{1,3})\b/i.exec(name);
    if (namedEpisode && Number(namedEpisode[2]) !== Number(input.episode)) continue;
    const language = fileLanguage(name);
    subtitles.push({
      url: file.url as string,
      language: language === 'en' ? 'English' : 'Japanese',
      language_code: language,
      format: formatOf(name),
      provider: 'jimaku',
    });
    if (subtitles.length >= 8) break;
  }
  return subtitles;
}