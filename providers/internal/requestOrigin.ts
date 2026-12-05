// Request-derived public origin for browser-facing links (internal/requestOrigin.ts).
//
// The providers layer is deployed wherever the operator puts it — localhost today,
// a platform subdomain tomorrow, a custom domain later — so nothing about the host
// is baked into config. The origin is reconstructed per request instead.
//
// Fastify runs with `trustProxy: true`, so `request.protocol` and
// `request.hostname` already reflect the proxy-reconstructed values
// (X-Forwarded-Proto / X-Forwarded-Host) from the first trusted hop, and are NOT
// a client-supplied Host header — a real reverse proxy overwrites Host. Delegating
// to Fastify keeps the trust decision in one place rather than re-parsing headers
// here (which would trust them even where Fastify would not).

/** Minimal request shape the origin derivation needs (Fastify request satisfies it). */
export interface OriginRequest {
  protocol?: string;
  hostname?: string;
  headers?: Record<string, unknown>;
}

/**
 * Origin for browser-facing links (e.g. sealed /subtitles/p urls), derived from
 * the live request so the layer is correct wherever it is deployed. `hostname`
 * keeps the port, so `localhost:10000` round-trips intact.
 */
export function requestOrigin(request: OriginRequest): string {
  const scheme = String(request.protocol ?? 'http').toLowerCase() === 'https' ? 'https' : 'http';
  const host = request.hostname || String(request.headers?.host ?? '') || 'localhost';
  return `${scheme}://${host}`;
}