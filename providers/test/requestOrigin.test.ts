// Tests for request-derived public origin (internal/requestOrigin.ts): the layer
// must build browser-facing links from the live request, not a hardcoded host.

import test from 'node:test';
import assert from 'node:assert/strict';
import { requestOrigin } from '../internal/requestOrigin.js';

test('direct request uses protocol + host, keeping the port (localhost:10000)', () => {
  const origin = requestOrigin({ protocol: 'http', hostname: 'localhost:10000', headers: { host: 'localhost:10000' } });
  assert.equal(origin, 'http://localhost:10000');
});

test('behind a proxy, Fastify-resolved protocol + host are used (vercel.app)', () => {
  // Under trustProxy, Fastify sets protocol/hostname from X-Forwarded-*; the
  // helper simply consumes those resolved values.
  const origin = requestOrigin({ protocol: 'https', hostname: 'app.vercel.app', headers: {} });
  assert.equal(origin, 'https://app.vercel.app');
});

test('a custom future domain is honoured with no code change', () => {
  const origin = requestOrigin({ protocol: 'https', hostname: 'media.example.org' });
  assert.equal(origin, 'https://media.example.org');
});

test('a non-https protocol falls back to http', () => {
  const origin = requestOrigin({ protocol: 'ftp', hostname: 'x.test' });
  assert.equal(origin, 'http://x.test');
});

test('missing hostname falls back to the raw Host header', () => {
  const origin = requestOrigin({ protocol: 'http', headers: { host: 'raw.example.com:8080' } });
  assert.equal(origin, 'http://raw.example.com:8080');
});

test('missing everything yields localhost rather than "undefined"', () => {
  const origin = requestOrigin({ headers: {} });
  assert.equal(origin, 'http://localhost');
});