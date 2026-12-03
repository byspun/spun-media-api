// Subtitle proxy token + serve logic (internal to the providers layer).
//
// SubDL is the one subtitle provider whose search results are *archives* (a zip
// per language) rather than a direct playable file. The providers layer proxies
// those internally: the /subtitles flow seals each archive reference into a
// short-lived capability token and exports a url pointing at the /subtitles/p
// endpoint. When that endpoint is hit, the token is verified, the archive is
// fetched, unzipped, converted to WebVTT, and streamed. The exported url is thus
// ready-to-play and the result carries an empty headers block — nothing
// downstream (the metadata layer included) fetches or converts anything.
//
// The capability token is AES-GCM encrypted and bound to one track, so the
// /subtitles/p endpoint needs no other auth: possession of the token IS the
// capability. This is the same model the metadata layer used for its proxy.

import { unzipSync } from 'fflate';
import type { RawSubtitle } from './types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TOKEN_VERSION = 1;
const TOKEN_AAD = encoder.encode('spun-media-api:subtitle-token:v1');

export const SUBTITLE_TOKEN_TTL_SECONDS = 15 * 60;

const MAX_ARCHIVE_BYTES = 5 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 20;
const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

// Upstream hosts we will fetch subtitle bytes from. SubDL serves archives from
// its CDN; the allowlist keeps the endpoint from being used as an open fetcher.
const ALLOWED_SUBTITLE_HOSTS = ['subdl.com', 'dl.subdl.com'];

type CryptoKey = import('node:crypto').webcrypto.CryptoKey;

interface SubtitleTokenPayload {
  v: 1;
  kind: 'subtitle';
  archive_url: string;
  headers?: Record<string, string>;
  language_code: string;
  expires_at: number;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function importKey(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  return crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function isValidPayload(value: unknown): value is SubtitleTokenPayload {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return (
    p.v === TOKEN_VERSION &&
    p.kind === 'subtitle' &&
    typeof p.archive_url === 'string' &&
    p.archive_url.length > 0 &&
    typeof p.language_code === 'string' &&
    typeof p.expires_at === 'number' &&
    Number.isFinite(p.expires_at)
  );
}

async function encrypt(payload: SubtitleTokenPayload, secret: string): Promise<string> {
  if (!secret) throw new Error('Missing subtitle token secret.');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await importKey(secret);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: TOKEN_AAD }, key, encoder.encode(JSON.stringify(payload)));
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`;
}

async function decrypt(secret: string, token: string, now: number): Promise<SubtitleTokenPayload | null> {
  if (!secret || !token || token.length > 8192) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const iv = fromBase64Url(parts[0]);
    const ciphertext = fromBase64Url(parts[1]);
    if (iv.length !== 12 || ciphertext.length < 17) return null;
    const key = await importKey(secret);
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: TOKEN_AAD }, key, ciphertext);
    const payload = JSON.parse(decoder.decode(decrypted));
    if (typeof payload?.expires_at !== 'number' || payload.expires_at <= now) return null;
    return isValidPayload(payload) ? payload : null;
  } catch {
    return null;
  }
}

/**
 * Seal a provider subtitle reference into a same-origin /subtitles/p url.
 * Returns null when no secret is configured or the reference has no archive url.
 */
export async function createSubtitleProxyUrl(
  secret: string,
  subtitle: Pick<RawSubtitle, 'url' | 'language_code' | 'headers'>,
  origin: string,
  now = Date.now(),
): Promise<string | null> {
  if (!secret || !subtitle.url) return null;
  const expiresAt = now + SUBTITLE_TOKEN_TTL_SECONDS * 1000;
  const headers = Object.fromEntries(Object.entries(subtitle.headers ?? {}).filter(([k, v]) => k.length < 80 && v.length < 2000));
  const token = await encrypt(
    { v: 1, kind: 'subtitle', archive_url: subtitle.url, headers, language_code: subtitle.language_code, expires_at: expiresAt },
    secret,
  );
  return `${origin.replace(/\/$/, '')}/subtitles/p?t=${encodeURIComponent(token)}`;
}

// ─── Serve-time resolution ──────────────────────────────────────────────────

function isAllowedSubtitleUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return (
      url.protocol === 'https:' &&
      ALLOWED_SUBTITLE_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
    );
  } catch {
    return false;
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!response.body) return null;
  const declared = response.headers.get('Content-Length');
  if (declared && Number(declared) > maxBytes) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function filterHeaders(headers: Record<string, string>): Record<string, string> {
  const allowed = new Set(['accept', 'cookie', 'origin', 'referer', 'user-agent', 'x-requested-with']);
  return Object.fromEntries(Object.entries(headers).filter(([k, v]) => allowed.has(k.toLowerCase()) && v.length < 2000));
}

async function fetchArchive(url: string, headers: Record<string, string>): Promise<Uint8Array | null> {
  if (!isAllowedSubtitleUrl(url)) return null;
  try {
    // Manual redirect handling: `redirect: 'follow'` would let an allowed SubDL
    // URL bounce to an arbitrary host, so every hop is re-checked against the
    // allowlist and the chain is capped.
    let currentUrl = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await fetch(currentUrl, {
        redirect: 'manual',
        headers: {
          Accept: 'text/vtt, text/plain, application/x-subrip, application/zip, */*',
          'User-Agent': 'Mozilla/5.0 (compatible; SpunMediaSubtitleProxy/1.0)',
          ...filterHeaders(headers),
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) return null;
        const next = new URL(location, currentUrl).toString();
        if (!isAllowedSubtitleUrl(next)) return null;
        currentUrl = next;
        continue;
      }
      if (!response.ok) return null;
      return await readLimited(response, MAX_ARCHIVE_BYTES);
    }
    return null; // redirect chain exceeded MAX_REDIRECTS
  } catch {
    return null;
  }
}

function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

function extractSubtitleFile(archiveBytes: Uint8Array, languageCode: string): Uint8Array | null {
  let entryCount = 0;
  let declaredBytes = 0;
  let invalid = false;
  try {
    const archive = unzipSync(archiveBytes, {
      filter: (file) => {
        entryCount++;
        const name = file.name.replace(/\\/g, '/');
        const unsafe = name.startsWith('/') || name.split('/').includes('..');
        if (entryCount > MAX_ARCHIVE_ENTRIES || unsafe || !Number.isSafeInteger(file.originalSize) || file.originalSize < 1) {
          invalid = true;
          return false;
        }
        if (!name.toLowerCase().endsWith('.srt') && !name.toLowerCase().endsWith('.vtt')) return false;
        if (file.originalSize > MAX_SUBTITLE_BYTES) {
          invalid = true;
          return false;
        }
        declaredBytes += file.originalSize;
        if (declaredBytes > MAX_SUBTITLE_BYTES) {
          invalid = true;
          return false;
        }
        return true;
      },
    });
    if (invalid || entryCount === 0) return null;
    const entries = Object.entries(archive).filter(([, bytes]) => bytes.byteLength > 0 && bytes.byteLength <= MAX_SUBTITLE_BYTES);
    if (!entries.length) return null;
    const normalized = languageCode.toLowerCase();
    const preferred = entries.find(([name]) => name.toLowerCase().includes(normalized));
    return (preferred ?? entries[0])[1];
  } catch {
    return null;
  }
}

function decodeSubtitle(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  return new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
}

function looksLikeVtt(text: string): boolean {
  return /^\s*WEBVTT(?:\s|$)/i.test(text);
}

function looksLikeCue(text: string): boolean {
  return /\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s+-->\s+\d{1,2}:\d{2}:\d{2}[,.]\d{3}/.test(text);
}

/** SRT → WebVTT. Mirrors metadata/src/utils/srtToVtt.ts. */
export function srtToVtt(srt: string): string {
  const normalised = srt.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const lines = normalised.split('\n');
  const output = ['WEBVTT', ''];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) { i++; continue; }
    if (/^\d+$/.test(line)) {
      i++;
      if (i < lines.length) {
        const vttTs = lines[i].trim().replace(/,/g, '.');
        if (vttTs.includes('-->')) {
          output.push(vttTs);
          i++;
          const cueLines: string[] = [];
          while (i < lines.length && lines[i].trim() !== '') {
            cueLines.push(lines[i]);
            i++;
          }
          if (cueLines.length > 0) {
            output.push(...cueLines);
            output.push('');
          }
        } else {
          i++;
        }
      }
    } else {
      i++;
    }
  }
  return output.join('\n');
}

export interface ServedSubtitle {
  body: string;
  languageCode: string;
}

/**
 * Serve the track behind a valid token: verify → fetch → unzip → SRT→VTT → text.
 * Returns null when the token is invalid/expired or any step fails.
 */
export async function serveSubtitleToken(secret: string, token: string, now = Date.now()): Promise<ServedSubtitle | null> {
  const payload = await decrypt(secret, token, now);
  if (!payload) return null;

  const sourceBytes = await fetchArchive(payload.archive_url, payload.headers ?? {});
  if (!sourceBytes) return null;

  const subtitleBytes = isZip(sourceBytes) ? extractSubtitleFile(sourceBytes, payload.language_code) : sourceBytes;
  if (!subtitleBytes) return null;

  const text = decodeSubtitle(subtitleBytes).trim();
  if (!looksLikeCue(text)) return null;

  const body = looksLikeVtt(text) ? text : srtToVtt(text);
  if (!body.includes('-->')) return null;

  return { body, languageCode: payload.language_code };
}