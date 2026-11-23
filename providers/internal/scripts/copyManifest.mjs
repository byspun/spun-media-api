// Postbuild: copies manifest.json into the compiled dist tree.
//
// tsc only emits .js files; it does not copy non-code assets like manifest.json.
// The compiled server (node dist/providers/index.js) resolves the manifest at
// dist/providers/manifest.json (see internal/manifest.ts resolveManifestPath),
// so without this copy the production start path loads zero providers.
//
// Run via `npm run postbuild` (wired into build). Idempotent.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const providersRoot = path.resolve(here, '../..'); // internal/scripts -> providers/
const src = path.join(providersRoot, 'manifest.json');
const outDir = path.join(providersRoot, 'dist/providers');
const dest = path.join(outDir, 'manifest.json');

if (!fs.existsSync(src)) {
  console.error(`[postbuild:copy-manifest] Source not found: ${src}`);
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(src, dest);
console.log(`[postbuild:copy-manifest] Copied manifest.json -> ${path.relative(process.cwd(), dest)}`);