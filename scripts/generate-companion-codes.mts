/**
 * Keep the Rust Companion's error-code tables identical to the TypeScript ones.
 *
 * `packages/diagnostics` decides which codes are safe to show an Agent and which
 * fault domain they belong to. The Rust binary re-implements that decision so it
 * can answer without a Node runtime, which means the two lists can drift apart
 * silently: a code added on one side would be reported as `INTERNAL_ERROR` on the
 * other. This script exports the sets from the TypeScript source and the crate
 * asserts against the exported file in `cargo test`.
 *
 * Usage:
 *   node scripts/generate-companion-codes.mts           # rewrite the manifest
 *   node scripts/generate-companion-codes.mts --check   # fail on drift
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_ERROR_CODES } from '../packages/diagnostics/src/index.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'apps/cospace-companion/contract/error-codes.json');

const manifest = {
  safe: [...REVIEW_ERROR_CODES.safe],
  core: [...REVIEW_ERROR_CODES.core],
  edge: [...REVIEW_ERROR_CODES.edge],
  external: [...REVIEW_ERROR_CODES.external],
};
const rendered = `${JSON.stringify(manifest, null, 2)}\n`;

if (process.argv.includes('--check')) {
  const current = await readFile(target, 'utf8').catch(() => '');
  if (current !== rendered) {
    console.error('companion-codes: error-code manifest is stale');
    console.error(
      `  run \`node scripts/generate-companion-codes.mts\` to refresh ${path.relative(root, target)}`,
    );
    process.exit(1);
  }
  console.log(`companion-codes: ${manifest.safe.length} safe codes match the TypeScript tables`);
} else {
  await writeFile(target, rendered);
  console.log(`companion-codes: wrote ${path.relative(root, target)}`);
}
