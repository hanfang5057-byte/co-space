/**
 * Deploy gate: the website must never advertise a DSH plugin version that npm
 * does not serve yet.
 *
 * `apps/site/index.html` names an exact version, pinned to
 * `release/npm-version.json` by `npm run sync:install-commands`. A release pull
 * request updates both before the package clears staged npm approval, so the
 * checked-in value is briefly ahead of the registry. Deploying inside that
 * window would publish an install command that fails for every visitor with
 * `ETARGET`.
 *
 * The publish workflow re-triggers Pages once the release converges, so a
 * failure here during the approval window is expected and heals on that run.
 * This mirrors the Local Server channel check in the same workflow.
 *
 * Usage:
 *   node scripts/verify-site-install-command.mjs
 *   node scripts/verify-site-install-command.mjs --wait-for-registry [--timeout-seconds 1200]
 */
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { reviewInstallCommands } from './sync-install-commands.mjs';

const root = path.resolve(import.meta.dirname, '..');
const SITE = 'apps/site/index.html';
const REGISTRY_INTERVAL_MS = 10_000;

const args = process.argv.slice(2);
const waitForRegistry = args.includes('--wait-for-registry');
const timeoutFlag = args.indexOf('--timeout-seconds');
const timeoutSeconds = timeoutFlag === -1 ? 1200 : Number(args[timeoutFlag + 1]);

/** Version npm currently serves for the pinned spec, or '' when unavailable. */
function registryVersion(version) {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    return execFileSync(command, ['view', `dsh-plugin-space@${version}`, 'version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

const site = await readFile(path.join(root, SITE), 'utf8');
const release = JSON.parse(await readFile(path.join(root, 'release/npm-version.json'), 'utf8'));
const review = reviewInstallCommands(site, release.version);

const problems = [];
if (review.missing) problems.push(`${SITE} advertises no DSH plugin install command`);
for (const command of review.stale) {
  problems.push(`${SITE} advertises ${JSON.stringify(command)} but the release is ${release.version}`);
}
for (const command of review.floating) {
  problems.push(`${SITE} advertises ${JSON.stringify(command)} with a floating dist-tag`);
}
if (problems.length > 0) {
  for (const problem of problems) console.error(`verify-site-install-command: ${problem}`);
  console.error('verify-site-install-command: run `npm run sync:install-commands` and commit the result.');
  process.exit(1);
}

if (!waitForRegistry) {
  console.log(`verify-site-install-command: ${SITE} advertises ${review.pinned}`);
  process.exit(0);
}

if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) {
  console.error('verify-site-install-command: --timeout-seconds requires a positive integer');
  process.exit(1);
}

const deadline = Date.now() + timeoutSeconds * 1000;
let served = registryVersion(release.version);
for (let attempt = 1; served !== release.version && Date.now() < deadline; attempt += 1) {
  if (attempt % 10 === 1) {
    console.log(
      `Waiting for npm to serve dsh-plugin-space@${release.version} (attempt ${attempt}, found ${served || 'nothing'}). Approve the staged package if it is still pending.`,
    );
  }
  await new Promise(resolve => setTimeout(resolve, REGISTRY_INTERVAL_MS));
  served = registryVersion(release.version);
}

if (served !== release.version) {
  console.error(
    `verify-site-install-command: npm still serves ${served || 'nothing'} for dsh-plugin-space@${release.version} after ${timeoutSeconds}s. Approve the staged package in npm, then rerun this job.`,
  );
  process.exit(1);
}

console.log(`verify-site-install-command: npm serves dsh-plugin-space@${release.version}; the site command is installable.`);
