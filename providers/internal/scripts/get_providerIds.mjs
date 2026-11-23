// Thin wrapper: regenerates internal/providerIds.ts from manifest.json.
//
// The derivation logic lives in ../manifest.ts (the single authority). This
// wrapper exists only so `npm run gen:provider-ids` has an entry point that
// works under both tsx (dev) and node-after-build. It imports the manifest
// module, calls writeProviderIds(), and reports the result.

import { writeProviderIds } from '../manifest.ts';

try {
  const names = writeProviderIds();
  console.log(`[gen:provider-ids] Wrote ${names.length} provider ids to internal/providerIds.ts`);
} catch (error) {
  console.error(`[gen:provider-ids] Failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}