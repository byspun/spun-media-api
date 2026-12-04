// Subtitle language filtering (internal/subtitleFilter.ts).
//
// `?language=` on /subtitles narrows results to a requested language code. The
// values `sub` and `dub` are an AUDIO preference for streams/downloads, not a
// subtitle language, so they must be ignored here. Matching is on the primary
// subtag so `pt-BR` satisfies `?language=pt`.

export interface LanguageTagged {
  language_code: string;
}

/**
 * Filters results to the wanted language code. Returns the input unchanged when
 * no usable filter is supplied (absent, `both`, `sub`, `dub`) so subtitle
 * endpoints stay unfiltered by default.
 */
export function filterByLanguage<T extends LanguageTagged>(results: T[], language: unknown): T[] {
  const wanted = String(language ?? '').trim().toLowerCase();
  if (!wanted || wanted === 'both' || wanted === 'sub' || wanted === 'dub') return results;
  return results.filter((item) => {
    const code = String(item?.language_code ?? '').toLowerCase();
    return code === wanted || code.split(/[-_]/)[0] === wanted;
  });
}