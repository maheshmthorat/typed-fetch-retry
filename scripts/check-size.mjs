// Reports the minified + gzipped size of the ESM and CJS bundles.
// Fails (exit 1) when either exceeds the budget. (Raised from 2048 after the
// correctness fixes for stream bodies/duplex, mid-body timeouts, full helper
// set and network-error classification — see README "Notes".)
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const BUDGET = 2300;
let failed = false;

for (const file of ['dist/index.js', 'dist/index.cjs']) {
  const raw = readFileSync(file);
  const gz = gzipSync(raw, { level: 9 }).length;
  const ok = gz <= BUDGET;
  if (!ok) failed = true;
  console.log(`${file}: ${(raw.length / 1024).toFixed(2)} KB minified, ${(gz / 1024).toFixed(2)} KB gzipped ${ok ? 'OK' : 'OVER BUDGET'}`);
}

if (failed) process.exit(1);
