// Tests for manifest validation, malformed entries, and duplicate priority conflicts
// (internal/manifest.ts). Uses the real manifest.json plus synthetic malformed entries.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readManifestEntries,
  stripJsonComments,
  validateManifestEntry,
  findPriorityConflicts,
} from '../internal/manifest.js';

test('stripJsonComments removes // comments but preserves strings with //', () => {
  const input = '{\n  // a comment\n  "url": "https://x.test/a"\n}';
  const out = stripJsonComments(input);
  assert.ok(!out.includes('a comment'));
  assert.ok(out.includes('https://x.test/a'), 'url inside a string is preserved');
});

test('the real manifest parses and every entry is structurally valid', () => {
  const entries = readManifestEntries();
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    const issues = validateManifestEntry(entry);
    assert.deepEqual(issues, [], `entry ${entry.name} should be valid, got ${JSON.stringify(issues)}`);
  }
});

test('the real manifest has no duplicate priority conflicts', () => {
  const conflicts = findPriorityConflicts(readManifestEntries() as any);
  assert.deepEqual(conflicts, [], `unexpected conflicts: ${JSON.stringify(conflicts)}`);
});

test('a malformed entry (missing name/module/enabled) reports issues', () => {
  const issues = validateManifestEntry({} as any);
  const reasons = issues.map((i) => i.reason).join(' | ');
  assert.match(reasons, /name/);
  assert.match(reasons, /module/);
  assert.match(reasons, /enabled/);
});

test('an entry with an unknown media type is flagged', () => {
  const issues = validateManifestEntry({
    name: 'x', module: './x.ts', enabled: true, type: ['documentaries'], capabilities: ['streaming'],
  } as any);
  assert.ok(issues.some((i) => i.reason.includes('unknown media type')));
});

test('an entry with an unknown capability is flagged', () => {
  const issues = validateManifestEntry({
    name: 'x', module: './x.ts', enabled: true, type: ['movies'], capabilities: ['teleporting'],
  } as any);
  assert.ok(issues.some((i) => i.reason.includes('unknown capability')));
});

test('an entry with an invalid supportedIds is flagged', () => {
  const issues = validateManifestEntry({
    name: 'x', module: './x.ts', enabled: true, type: ['movies'], capabilities: ['streaming'], supportedIds: ['moviebox'],
  } as any);
  assert.ok(issues.some((i) => i.reason.includes('supportedIds')));
});

test('duplicate priorities on the same type+capability are detected', () => {
  const conflicts = findPriorityConflicts([
    { name: 'a', type: ['movies'], capabilities: ['streaming'], priority_stream: 1 },
    { name: 'b', type: ['movies'], capabilities: ['streaming'], priority_stream: 1 },
    { name: 'c', type: ['movies'], capabilities: ['streaming'], priority_stream: 2 },
  ]);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].names.sort(), ['a', 'b']);
  assert.equal(conflicts[0].priority, 1);
});

test('same priority on different capabilities is NOT a conflict', () => {
  const conflicts = findPriorityConflicts([
    { name: 'a', type: ['movies'], capabilities: ['streaming', 'downloading'], priority_stream: 1, priority_download: 1 },
  ]);
  assert.deepEqual(conflicts, []);
});

test('same priority on different media types is NOT a conflict', () => {
  const conflicts = findPriorityConflicts([
    { name: 'a', type: ['movies'], capabilities: ['streaming'], priority_stream: 1 },
    { name: 'b', type: ['series'], capabilities: ['streaming'], priority_stream: 1 },
  ]);
  assert.deepEqual(conflicts, []);
});