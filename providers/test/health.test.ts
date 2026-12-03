// Tests for health-check timeout handling and failure isolation (internal/health.ts).
// Uses the exported HealthMonitor with injected fake resolution functions so no
// real provider or network is involved.

import test from 'node:test';
import assert from 'node:assert/strict';
import { HealthMonitor } from '../internal/health.js';

// A fixture that resolves instantly with a valid stream.
const okStream = async () => ({ streams: [{ url: 'https://x.test/a' }], subtitles: [] });
// A fixture that blocks until aborted — used to exercise the abortable timeout
// without leaving a truly-never-settling promise behind (which the test runner
// flags as a dangling async op).
const hangUntilAborted = (_name: string, _fixture: any, signal?: AbortSignal) =>
  new Promise((_resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });

test('a hanging provider check is timed out (degraded) without blocking others', async () => {
  // Short timeout so the test is fast; the hanging promise is abandoned via race.
  const monitor = new HealthMonitor(200);
  // Replace the manifest targets with a single hanging job by overriding internals.
  (monitor as any).manifestEntries = [
    { name: 'anikage', module: './anikage.ts', enabled: true, type: ['anime'], capabilities: ['streaming'], supportedIds: ['anilist'], priority_stream: 1 },
  ];
  monitor.setResolutionFunctions(
    (async () => ({ streams: [], subtitles: [] })) as any,
    (async () => ({ downloads: [], subtitles: [] })) as any,
    { testStream: hangUntilAborted as any, testDownload: okStream as any, testSubtitles: okStream as any },
  );

  const start = Date.now();
  await monitor.runHealthChecks();
  const elapsed = Date.now() - start;

  const summary = monitor.getHealthSummary();
  // The hanging streaming check must not hang the whole run; it resolves via the
  // per-check timeout path. We assert the run completed and recorded a non-healthy
  // status for the provider rather than throwing or hanging.
  assert.ok(elapsed < 130_000, `run should not hang (took ${elapsed}ms)`);
  assert.equal(summary.providers.anikage.status, 'degraded');
});

test('a failing provider check does not prevent other providers from being checked', async () => {
  const monitor = new HealthMonitor();
  (monitor as any).manifestEntries = [
    { name: 'anikage', module: './anikage.ts', enabled: true, type: ['anime'], capabilities: ['streaming'], supportedIds: ['anilist'], priority_stream: 1 },
    { name: 'anv', module: './anv.ts', enabled: true, type: ['anime'], capabilities: ['streaming'], supportedIds: ['anilist'], priority_stream: 2 },
  ];
  let calls = 0;
  monitor.setResolutionFunctions(
    (async () => ({ streams: [], subtitles: [] })) as any,
    (async () => ({ downloads: [], subtitles: [] })) as any,
    {
      testStream: (async (name: string) => {
        calls++;
        if (name === 'anikage') throw new Error('boom');
        return { streams: [{ url: 'https://x.test/a' }], subtitles: [] };
      }) as any,
      testDownload: okStream as any,
      testSubtitles: okStream as any,
    },
  );

  await monitor.runHealthChecks();
  const summary = monitor.getHealthSummary();
  assert.equal(calls, 2, 'both providers were checked despite the first throwing');
  assert.equal(summary.providers.anikage.status, 'down');
  assert.equal(summary.providers.anv.status, 'healthy');
});