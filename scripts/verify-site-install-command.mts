/** Verify that Pages installs stable channels and its DSH pin matches npm latest. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { npmLatest, validateStableSite } from './site-install-policy.mts';

const root = path.resolve(import.meta.dirname, '..');
const built = process.argv.includes('--built');
const waitForRegistry = process.argv.includes('--wait-for-registry');
// Both published pages carry the command. Checking only `/` would let the
// English page drift to another version without anyone noticing.
const sitePaths = built
  ? ['apps/site/dist/index.html', 'apps/site/dist/en/index.html']
  : ['apps/site/Site.tsx'];
const pins = new Set<string>();
for (const sitePath of sitePaths) {
  const html = await readFile(path.join(root, sitePath), 'utf8');
  pins.add(validateStableSite(html));
}
const [pinned] = [...pins];
if (pins.size !== 1)
  throw new Error(`Published pages disagree on the DSH pin: ${[...pins].join(', ')}`);
if (waitForRegistry) {
  const latestDsh = npmLatest('dsh-plugin-space');
  if (pinned !== latestDsh)
    throw new Error(
      `Pages DSH pin ${pinned} differs from latest ${latestDsh}; rebuild before deploying.`,
    );
  console.log(`Verified DSH latest ${latestDsh} on ${sitePaths.length} page(s).`);
} else console.log(`Verified stable Pages install commands; DSH pin ${pinned}.`);
