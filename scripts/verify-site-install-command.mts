/** Verify that Pages installs stable channels and its DSH pin matches npm latest. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { npmLatest, validateStableSite } from './site-install-policy.mts';

const root = path.resolve(import.meta.dirname, '..');
const built = process.argv.includes('--built');
const waitForRegistry = process.argv.includes('--wait-for-registry');
const sitePath = built ? 'apps/site/dist/index.html' : 'apps/site/index.html';
const html = await readFile(path.join(root, sitePath), 'utf8');
const pinned = validateStableSite(html);
if (waitForRegistry) {
  const latestDsh = npmLatest('dsh-plugin-space');
  if (pinned !== latestDsh)
    throw new Error(
      `Pages DSH pin ${pinned} differs from latest ${latestDsh}; rebuild before deploying.`,
    );
  console.log(`Verified DSH latest ${latestDsh}.`);
} else console.log(`Verified stable Pages install commands; DSH pin ${pinned}.`);
