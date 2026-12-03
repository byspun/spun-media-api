// Centralized manifest loading for the providers layer.
//
// manifest.json is the single source of truth for which providers exist, what
// media types/capabilities they serve, which ID systems they use, and their
// fallback priorities. Both the runtime registry (index.ts) and the health
// monitor (health.ts) need the parsed entries, and both must resolve the same
// file whether running from source (tsx) or compiled (dist). That logic lives
// here once instead of being duplicated with subtly different path math.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Provider manifest entry shape (from manifest.json). */
export interface ManifestProviderEntry {
  name: string;
  module: string;
  enabled: boolean;
  type?: unknown;
  capabilities?: unknown;
  supportedIds?: unknown;
  priority_stream?: unknown;
  priority_download?: unknown;
  priority_subtitles?: unknown;
}

/**
 * Strips // line comments from JSONC while leaving string literals intact
 * (so a URL like "https://..." inside a string is not truncated).
 */
export function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  let inLineComment = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inLineComment) {
      if (ch === '\n') { inLineComment = false; out += ch; }
      continue;
    }
    if (!inString && ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '"' && raw[i - 1] !== '\\') inString = !inString;
    out += ch;
  }
  return out;
}

/**
 * Resolves the manifest path for the current runtime.
 * Source layout:  providers/internal/manifest.ts  → ../../manifest.json
 * Compiled layout: providers/dist/providers/internal/manifest.js → ../../../manifest.json
 * We anchor on import.meta.url and walk up to whichever ancestor holds manifest.json.
 */
function resolveManifestPath(): string {
  // This module lives in internal/ in both source and dist. The manifest sits
  // one level up (internal/ -> providers/manifest.json). In the compiled dist
  // layout it is dist/providers/manifest.json, still one level up from
  // dist/providers/internal/. Try a few depths so we resolve correctly no
  // matter whether import.meta.url points at source or compiled output.
  const candidates = [
    new URL('../manifest.json', import.meta.url), // internal/ -> providers/manifest.json
    new URL('../../manifest.json', import.meta.url), // extra safety for nested layouts
    new URL('./manifest.json', import.meta.url),
  ];
  for (const candidate of candidates) {
    const path = fileURLToPath(candidate);
    if (fs.existsSync(path)) return path;
  }
  return fileURLToPath(candidates[0]);
}

/** Reads and parses the manifest's provider entries. Throws on read/parse failure. */
export function readManifestEntries(): ManifestProviderEntry[] {
  const raw = fs.readFileSync(resolveManifestPath(), 'utf8');
  const parsed = JSON.parse(stripJsonComments(raw)) as { providers?: ManifestProviderEntry[] };
  if (!Array.isArray(parsed.providers)) {
    throw new Error('manifest.json must contain a top-level "providers" array');
  }
  return parsed.providers;
}

// ─── ProviderId derivation ───────────────────────────────────────────────────
//
// The ProviderId union (internal/providerIds.ts) must list every provider name
// in the manifest. A union is a compile-time construct, so TypeScript cannot
// compute it by calling a function — the literal text must exist on disk for
// tsc to read. This module owns the derivation: it emits that text, and a thin
// wrapper (internal/get_providerIds.mjs) writes it. Keeping the logic here means
// the manifest module is the single authority, not a stray build script.

/** Returns the ordered list of provider names declared in the manifest. */
export function getProviderNames(entries?: ManifestProviderEntry[]): string[] {
  const list = entries ?? readManifestEntries();
  return list.map((entry) => entry.name).filter((name): name is string => typeof name === 'string' && name.length > 0);
}

/** Builds the full text of internal/providerIds.ts from the manifest's names. */
export function generateProviderIdsSource(names: string[]): string {
  if (names.length === 0) {
    throw new Error('generateProviderIdsSource: no provider names supplied');
  }
  const banner =
    '// AUTO-GENERATED from manifest.json by internal/get_providerIds.mjs.\n' +
    '// Do not edit by hand — run `npm run gen:provider-ids` (wired into build/dev).\n' +
    `// Source of truth: providers/manifest.json (${names.length} providers)\n\n`;
  const union = `export type ProviderId =\n  | ${names.map((n) => `'${n}'`).join('\n  | ')};\n\n`;
  const runtime = `/** Runtime list of every provider name declared in the manifest. */\n` +
    `export const PROVIDER_IDS = [${names.map((n) => `'${n}'`).join(', ')}] as const;\n`;
  return banner + union + runtime;
}

/** Path to the generated providerIds.ts, resolved for source vs dist layouts. */
function providerIdsPath(): string {
  // providerIds sits beside this module in both layouts:
  //   source: internal/providerIds.ts   compiled: dist/providers/internal/providerIds.js
  // Resolve the sibling .ts first (source), then the emitted .js (dist).
  const sibling = fileURLToPath(new URL('./providerIds.ts', import.meta.url));
  if (fs.existsSync(sibling)) return sibling;
  const jsSibling = fileURLToPath(new URL('./providerIds.js', import.meta.url));
  if (fs.existsSync(jsSibling)) return jsSibling;
  return sibling;
}

/**
 * Staleness guard (dev/build-time only). Verifies internal/providerIds.ts
 * still matches the manifest. Returns null when in sync (or when running from
 * the compiled dist build, where providerIds.js is authoritative and always
 * matches what was compiled), or a human-readable warning when stale/missing.
 * Called at startup so drift is caught loudly during development.
 */
export function checkProviderIdsFreshness(): string | null {
  // Only meaningful when running from source (tsx). In dist, the compiled
  // providerIds.js is the source of truth and cannot drift from the build.
  if (import.meta.url.includes('/dist/')) return null;

  const names = getProviderNames();
  const expected = generateProviderIdsSource(names);
  const path = providerIdsPath();
  let actual: string;
  try {
    actual = fs.readFileSync(path, 'utf8');
  } catch {
    return 'internal/providerIds.ts is missing — run `npm run gen:provider-ids` to regenerate it from the manifest.';
  }
  if (actual.trim() !== expected.trim()) {
    return `internal/providerIds.ts is stale (manifest has ${names.length} providers) — run \`npm run gen:provider-ids\` to regenerate.`;
  }
  return null;
}

/** Writes internal/providerIds.ts from the current manifest. Used by the wrapper. */
export function writeProviderIds(): string[] {
  const names = getProviderNames();
  fs.writeFileSync(providerIdsPath(), generateProviderIdsSource(names), 'utf8');
  return names;
}

// ─── Manifest validation helpers (pure, unit-testable) ─────────────────────────

export const VALID_MANIFEST_TYPES = ['movies', 'series', 'anime'] as const;
export const VALID_CAPABILITIES = ['streaming', 'downloading', 'subtitle'] as const;
export const VALID_ID_SYSTEMS = ['tmdb', 'imdb', 'anilist', 'mal'] as const;

export interface ManifestValidationIssue {
  name: string;
  reason: string;
}

/**
 * Validates a single manifest entry's required structure. Returns a list of
 * human-readable issues (empty = valid). Pure so it can be unit-tested without
 * loading the server. Does not check priorities (see findPriorityConflicts).
 */
export function validateManifestEntry(entry: ManifestProviderEntry): ManifestValidationIssue[] {
  const issues: ManifestValidationIssue[] = [];
  const name = typeof entry?.name === 'string' && entry.name ? entry.name : '(unnamed)';

  if (typeof entry?.name !== 'string' || !entry.name) issues.push({ name, reason: 'missing string "name"' });
  if (typeof entry?.module !== 'string' || !entry.module) issues.push({ name, reason: 'missing string "module"' });
  if (typeof entry?.enabled !== 'boolean') issues.push({ name, reason: '"enabled" must be a boolean' });

  if (!Array.isArray(entry?.type) || entry.type.length === 0) {
    issues.push({ name, reason: '"type" must be a non-empty array' });
  } else {
    for (const t of entry.type) {
      if (typeof t !== 'string' || !(VALID_MANIFEST_TYPES as readonly string[]).includes(t)) {
        issues.push({ name, reason: `unknown media type "${String(t)}"` });
      }
    }
  }

  if (!Array.isArray(entry?.capabilities) || entry.capabilities.length === 0) {
    issues.push({ name, reason: '"capabilities" must be a non-empty array' });
  } else {
    for (const c of entry.capabilities) {
      if (typeof c !== 'string' || !(VALID_CAPABILITIES as readonly string[]).includes(c)) {
        issues.push({ name, reason: `unknown capability "${String(c)}"` });
      }
    }
  }

  if (entry?.supportedIds !== undefined) {
    if (!Array.isArray(entry.supportedIds) || !entry.supportedIds.every((id) => typeof id === 'string' && (VALID_ID_SYSTEMS as readonly string[]).includes(id))) {
      issues.push({ name, reason: '"supportedIds" must be an array of valid id systems' });
    }
  }

  return issues;
}

export interface PriorityConflict {
  category: string;
  capability: string;
  priority: number;
  names: string[];
}

/**
 * Detects duplicate priorities among providers sharing a (media type, capability)
 * slot — the manifest's conflict rule. Pure and unit-testable. `entries` must be
 * the already type/capability-validated providers (the caller filters first).
 */
export function findPriorityConflicts(
  entries: Array<{ name: string; type: string[]; capabilities: string[]; priority_stream?: unknown; priority_download?: unknown; priority_subtitles?: unknown }>,
): PriorityConflict[] {
  const fieldFor: Record<string, 'priority_stream' | 'priority_download' | 'priority_subtitles'> = {
    streaming: 'priority_stream', downloading: 'priority_download', subtitle: 'priority_subtitles',
  };
  const conflicts: PriorityConflict[] = [];
  for (const capability of VALID_CAPABILITIES) {
    const field = fieldFor[capability];
    for (const type of VALID_MANIFEST_TYPES) {
      const byPriority = new Map<number, string[]>();
      for (const entry of entries) {
        if (!entry.type.includes(type) || !entry.capabilities.includes(capability)) continue;
        const raw = entry[field];
        if (raw === undefined || raw === null) continue;
        const priority = Number(raw);
        if (!Number.isFinite(priority) || priority < 0) continue;
        const group = byPriority.get(priority);
        if (group) group.push(entry.name);
        else byPriority.set(priority, [entry.name]);
      }
      for (const [priority, names] of byPriority) {
        if (names.length > 1) conflicts.push({ category: type, capability, priority, names });
      }
    }
  }
  return conflicts;
}