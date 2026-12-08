import CryptoJS from 'crypto-js';
import { detectFormat, isSafeHttpUrl, normalizeQuality, uniqueBy } from './internal/utils.js';
import { attachSubtitles } from './internal/normalizer.js';
import type { MovieProviderInput, RawStream, RawSubtitle, SeriesProviderInput } from './internal/types.js';

const BASE = 'https://api.hlowb.com';
const PKG = 'com.external.castle';
const CHANNEL = 'IndiaA';
const CLIENT = '1';
const LANG = 'en-US';
const HEADERS = { 'User-Agent': 'okhttp/4.9.3', Accept: 'application/json', 'Accept-Language': 'en-US,en;q=0.9', Referer: BASE };
const PLAYBACK = { Referer: BASE, 'User-Agent': 'Mozilla/5.0' };
async function req(url: string, init: RequestInit = {}): Promise<Response> { const r = await fetch(url, { ...init, headers: { ...HEADERS, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r; }
async function cipher(url: string, init?: RequestInit): Promise<string> { const t = (await (await req(url, init)).text()).trim(); try { return String(JSON.parse(t)?.data ?? t); } catch { return t; } }
function decrypt(value: string, secret: string): any { const material = CryptoJS.enc.Base64.parse(secret).concat(CryptoJS.enc.Utf8.parse('T!BgJB')); const key = CryptoJS.lib.WordArray.create(material.words.slice(0, 4), 16); return JSON.parse(CryptoJS.AES.decrypt(value, key, { iv: key, mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7 }).toString(CryptoJS.enc.Utf8)); }
function block(value: any): any { return value?.data && typeof value.data === 'object' ? value.data : value ?? {}; }
function subtitle(value: any): RawSubtitle | null { if (!isSafeHttpUrl(value?.url)) return null; return { url: value.url, language: String(value.abbreviate ?? value.title ?? 'Unknown'), language_code: String(value.abbreviate ?? 'und').toLowerCase(), format: 'vtt', provider: 'castle' }; }

function isSeriesInput(input: MovieProviderInput | SeriesProviderInput): input is SeriesProviderInput {
  return 'season' in input && 'episode' in input;
}

export async function getCastleStreams(input: MovieProviderInput | SeriesProviderInput, tmdbApiKey: string): Promise<RawStream[]> {
  try {
    // Movies and series share one catalog; only the TMDB endpoint and the
    // episode-selection strategy differ. Movies carry no season/episode, so they
    // must not enter the series branch (where `number === input.episode` is NaN).
    const isSeries = isSeriesInput(input);
    const tmdbPath = isSeries ? 'tv' : 'movie';
    const tmdb: any = await fetch(`https://api.themoviedb.org/3/${tmdbPath}/${input.tmdb_id}?api_key=${encodeURIComponent(tmdbApiKey)}&append_to_response=external_ids`, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json());
    const title = String((isSeries ? tmdb.name : tmdb.title) ?? input.title); const year = String((isSeries ? tmdb.first_air_date : tmdb.release_date) ?? input.year ?? '').slice(0, 4); const keyPayload: any = await (await req(`${BASE}/v0.1/system/getSecurityKey/1?channel=${CHANNEL}&clientType=${CLIENT}&lang=${LANG}`)).json(); const key = String(keyPayload.data);
    const searchUrl = `${BASE}/film-api/v1.1.0/movie/searchByKeyword?${new URLSearchParams({ channel: CHANNEL, clientType: CLIENT, keyword: year ? `${title} ${year}` : title, lang: LANG, mode: '1', packageName: PKG, page: '1', size: '30' })}`; const search = block(decrypt(await cipher(searchUrl), key)); const row = (search.rows ?? []).find((item: any) => String(item.title ?? item.name ?? '').toLowerCase().includes(title.toLowerCase())) ?? search.rows?.[0]; const movieId = row?.id ?? row?.redirectId ?? row?.redirectIdStr; if (!movieId) return [];
    let details = block(decrypt(await cipher(`${BASE}/film-api/v1.9.9/movie?channel=${CHANNEL}&clientType=${CLIENT}&lang=${LANG}&movieId=${movieId}&packageName=${PKG}`), key)); const season = isSeries ? details.seasons?.find((item: any) => Number(item.number) === input.season) : null; const currentId = season?.movieId ?? movieId; if (currentId !== movieId) details = block(decrypt(await cipher(`${BASE}/film-api/v1.9.9/movie?channel=${CHANNEL}&clientType=${CLIENT}&lang=${LANG}&movieId=${currentId}&packageName=${PKG}`), key));
    // Series: match the requested episode by number. Movies: the catalog models
    // a film as a single pseudo-episode (number: 1), so take the first one.
    const episode = isSeries ? details.episodes?.find((item: any) => Number(item.number) === input.episode) : details.episodes?.[0]; if (!episode?.id) return []; const body = { mode: '1', appMarket: 'GuanWang', clientType: CLIENT, woolUser: 'false', apkSignKey: 'ED0955EB04E67A1D9F3305B95454FED485261475', androidVersion: '13', movieId: String(currentId), episodeId: String(episode.id), languageId: '0', isNewUser: 'true', resolution: '2', packageName: PKG };
    const video = block(decrypt(await cipher(`${BASE}/film-api/v2.0.1/movie/getVideo2?clientType=${CLIENT}&packageName=${PKG}&channel=${CHANNEL}&lang=${LANG}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), key)); const subtitles = (video.subtitles ?? []).map(subtitle).filter(Boolean) as RawSubtitle[]; const values = Array.isArray(video.videos) && video.videos.some((item: any) => isSafeHttpUrl(item.url)) ? video.videos : [{ url: video.videoUrl, resolution: video.videoResolution ?? '720p' }]; const streams = values.filter((item: any) => isSafeHttpUrl(item.url)).map((item: any) => ({ url: item.url, format: detectFormat(item.url, 'mp4') as any, quality: normalizeQuality(item.resolutionDescription ?? item.resolution), audio: 'Original', provider: 'castle' as const, headers: PLAYBACK })); return attachSubtitles(streams, uniqueBy(subtitles, (item) => item.language_code));
  } catch { return []; }
}
