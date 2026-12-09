import { execFileSync } from 'node:child_process';
import { pinInstallCommands, reviewInstallCommands } from './sync-install-commands.mts';

const STABLE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export function validateStableSite(html: string): string {
  const match = /dsh plugin add dsh-plugin-space@([^\s<"'`]+)/.exec(html);
  const version = match?.[1];
  if (!version || !STABLE.test(version)) throw new Error('Pages must pin a stable DSH version');
  const review = reviewInstallCommands(html, version);
  if (review.stale.length || review.floating.length || review.missing)
    throw new Error('Pages contains inconsistent or floating DSH install commands');
  return version;
}

export function renderStableSite(html: string, latest: string): string {
  if (!STABLE.test(latest)) throw new Error('The DSH latest tag must resolve to a stable version');
  const rendered = pinInstallCommands(html, latest);
  if (validateStableSite(rendered) !== latest)
    throw new Error('Pages did not render the DSH latest version');
  return rendered;
}

export function npmLatest(name: string): string {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const version = execFileSync(command, ['view', `${name}@latest`, 'version', '--prefer-online'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
  }).trim();
  if (!STABLE.test(version)) throw new Error(`${name} latest does not resolve to a stable version`);
  return version;
}
