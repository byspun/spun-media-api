// Shared helpers for subtitle providers: language name → ISO-ish code mapping.
// Subtitle APIs return language names ("English") or their own codes; we
// normalise to a short lowercase code ("en") for the public SubtitleResult.

const LANG_MAP: Record<string, string> = {
  english: 'en',
  spanish: 'es',
  french: 'fr',
  german: 'de',
  portuguese: 'pt',
  arabic: 'ar',
  japanese: 'ja',
  chinese: 'zh',
  korean: 'ko',
  italian: 'it',
  russian: 'ru',
  hindi: 'hi',
  turkish: 'tr',
  polish: 'pl',
  indonesian: 'id',
  vietnamese: 'vi',
  thai: 'th',
  dutch: 'nl',
  swedish: 'sv',
  danish: 'da',
  finnish: 'fi',
  norwegian: 'no',
  czech: 'cs',
  greek: 'el',
  hebrew: 'he',
  romanian: 'ro',
  hungarian: 'hu',
  ukrainian: 'uk',
};

/** Normalise a language name or code to a short lowercase code. */
export function toLangCode(language: string | undefined | null): string {
  const value = String(language ?? '').trim().toLowerCase();
  if (!value) return 'en';
  if (LANG_MAP[value]) return LANG_MAP[value];
  // Already a short code (en, pt-BR, zh-CN…) → keep the primary subtag.
  const primary = value.split(/[-_]/)[0];
  return primary.length <= 3 ? primary : value.slice(0, 2);
}