// Centralised, consumer-facing subtitle normalisation (internal/subtitleNormalize.ts).
//
// Both subtitle sources — tracks attached to streaming-provider results and
// dedicated subtitle-provider results — pass through this one pipeline so the
// public shape is identical regardless of origin:
//
//   1. drop unsafe (non-http) urls
//   2. canonicalise the language to a code + display name (Intl.DisplayNames)
//   3. de-duplicate identical tracks (same url + language + format)
//   4. cap the collection at MAX_SUBTITLES_PER_LANGUAGE tracks per language
//
// Provider naming conventions ("Subtitles • English", "English Subtitles",
// "EN - English") never reach the response: the language code is the source of
// truth and the display name is derived from it, not from the provider label.

import type { ProviderId } from './types.js';
import { isSafeHttpUrl, uniqueBy } from './utils.js';

/** Policy: at most this many subtitle tracks are returned per language. */
export const MAX_SUBTITLES_PER_LANGUAGE = 2;

/** Minimal raw shape the pipeline needs; RawSubtitle satisfies it. */
export interface SubtitleTrack {
  url: string;
  language?: string | null;
  language_code?: string | null;
  format: 'vtt' | 'srt';
  provider?: ProviderId;
  headers?: Record<string, string>;
}

// ISO 639 language names keyed by code. Intl.DisplayNames covers the general
// case; this map pins the canonical names the API contract promises and acts as
// the fallback where Intl is unavailable or returns the code itself.
const CANONICAL_NAMES: Record<string, string> = {
  en: 'English',
  ja: 'Japanese',
  fr: 'French',
  es: 'Spanish',
  de: 'German',
  ko: 'Korean',
  zh: 'Chinese',
  pt: 'Portuguese',
  ru: 'Russian',
  ar: 'Arabic',
  hi: 'Hindi',
  it: 'Italian',
};

// ISO 639-2/3 (three-letter) → 639-1 (two-letter) for the common cases. Falls
// back to the primary subtag when a code isn't listed.
const THREE_TO_TWO: Record<string, string> = {
  eng: 'en',
  jpn: 'ja',
  fra: 'fr',
  fre: 'fr',
  spa: 'es',
  deu: 'de',
  ger: 'de',
  kor: 'ko',
  zho: 'zh',
  chi: 'zh',
  por: 'pt',
  rus: 'ru',
  ara: 'ar',
  hin: 'hi',
  ita: 'it',
};

// Words that appear in provider labels but are not language names.
const LABEL_NOISE = /\b(subtitles?|closed\s+captions?|cc|sdh|forced|embedded|track|lang(uage)?)\b/gi;

// Reverse lookup (full language name → code) for label fallback detection.
const NAME_TO_CODE: Record<string, string> = Object.entries(CANONICAL_NAMES).reduce(
  (acc, [code, name]) => ({ ...acc, [name.toLowerCase()]: code }),
  {} as Record<string, string>,
);

let displayNames: Intl.DisplayNames | null = null;
try {
  displayNames = new Intl.DisplayNames(['en'], { type: 'language' });
} catch {
  displayNames = null; // older runtime: fall back to the canonical map
}

/** A valid ISO 639 code is 2–3 letters, optionally with a regional subtag. */
function isValidCode(code: string): boolean {
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(code);
}

/** True when the code names a real language (Intl round-trips it unchanged for unknown codes). */
function isKnownCode(base: string): boolean {
  try {
    const name = displayNames?.of(base);
    return Boolean(name) && name!.toLowerCase() !== base;
  } catch {
    return Boolean(CANONICAL_NAMES[base]);
  }
}

/** Reduce any code (en, eng, en-US, zh-Hant) to its canonical two-letter base. */
function canonicalBase(code: string): string {
  const lower = code.trim().toLowerCase();
  const primary = lower.split(/[-_]/)[0];
  if (THREE_TO_TWO[primary]) return THREE_TO_TWO[primary];
  if (primary.length === 3) return primary; // unknown three-letter code: keep it
  return primary;
}

/** Best-effort language code from a free-form provider label. */
function codeFromLabel(label: string): string | null {
  const cleaned = label.replace(LABEL_NOISE, ' ').trim();
  // A full language name in the label is the strongest signal ("French Subtitles").
  for (const word of cleaned.split(/[^a-z]+/i)) {
    const byName = NAME_TO_CODE[word.toLowerCase()];
    if (byName) return byName;
  }
  // Otherwise a standalone 2–3 letter token that is a real language code.
  for (const word of cleaned.split(/[^a-z0-9]+/i)) {
    if (isValidCode(word) && isKnownCode(canonicalBase(word))) return canonicalBase(word);
  }
  return null;
}

/** Canonical display name for a base code, or null when genuinely unknown. */
function displayName(base: string): string | null {
  if (CANONICAL_NAMES[base]) return CANONICAL_NAMES[base];
  try {
    const name = displayNames?.of(base);
    if (name && name.toLowerCase() !== base) return name;
  } catch {
    // ignore and fall through
  }
  return null;
}

/**
 * Resolve a track's language to a canonical { code, name }. The supplied code
 * wins when valid; otherwise a code is inferred from the label. Returns
 * { code: '', name: null } when nothing usable can be derived, so the caller
 * can drop the track rather than invent a language.
 */
export function canonicalLanguage(languageCode: unknown, label: unknown): { code: string; name: string | null } {
  const rawCode = String(languageCode ?? '').trim();
  let base: string | null = null;

  // Trust the code only when it is well-formed AND names a real language; a
  // garbage-but-shaped code (e.g. "zzz") must fall through to the label.
  if (isValidCode(rawCode)) {
    const candidate = canonicalBase(rawCode);
    if (isKnownCode(candidate)) base = candidate;
  }
  if (!base) base = codeFromLabel(String(label ?? ''));

  if (!base) return { code: '', name: null };
  return { code: base, name: displayName(base) ?? (String(label ?? '').trim() || base) };
}

/** Public subtitle shape produced for the response envelope. */
export interface NormalizedSubtitle {
  url: string;
  language: string;
  language_code: string;
  format: 'vtt' | 'srt';
  headers: Record<string, string>;
}

/**
 * The single subtitle pipeline. Safe-URL filter → canonical language → dedup by
 * url+language+format → cap per language. Order is preserved so the first (often
 * best) track per language survives the cap.
 */
export function normalizeSubtitleTracks(tracks: SubtitleTrack[]): NormalizedSubtitle[] {
  const safe = tracks.filter((track) => isSafeHttpUrl(track?.url));

  const canonical = safe.map((track) => {
    const { code, name } = canonicalLanguage(track.language_code, track.language);
    return { track, code, name };
  });
  // Drop tracks whose language could not be resolved at all.
  const resolved = canonical.filter((entry) => entry.code);

  const deduped = uniqueBy(resolved, (entry) => `${entry.track.url}:${entry.code}:${entry.track.format}`);

  const perLanguage = new Map<string, number>();
  const out: NormalizedSubtitle[] = [];
  for (const { track, code, name } of deduped) {
    const used = perLanguage.get(code) ?? 0;
    if (used >= MAX_SUBTITLES_PER_LANGUAGE) continue;
    perLanguage.set(code, used + 1);
    out.push({
      url: track.url,
      language: name ?? code,
      language_code: code,
      format: track.format,
      headers: track.headers ?? {},
    });
  }
  return out;
}