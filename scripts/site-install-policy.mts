import { execFileSync } from 'node:child_process';
import { pinInstallCommands, reviewInstallCommands } from './sync-install-commands.mts';

const STABLE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export function validateStableSite(html: string): string {
  // The rendered page splits the command into spans so it can wrap on narrow
  // screens; strip tags before matching so the pin is still found.
  const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  // Capture only version characters: stripping tags removes the `<` that used
  // to stop the match before following copy such as “复制”.
  const match = /dsh plugin add dsh-plugin-space@([0-9A-Za-z.\-]+)/.exec(text);
  const version = match?.[1];
  if (!version || !STABLE.test(version)) throw new Error('Pages must pin a stable DSH version');
  const review = reviewInstallCommands(text, version);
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

/** Confirm one exact version is already published and therefore installable. */
export function npmPublishedVersion(name: string, version: string): string {
  if (!STABLE.test(version)) throw new Error(`${name}@${version} is not a stable version`);
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  let resolved: string;
  try {
    resolved = execFileSync(command, ['view', `${name}@${version}`, 'version', '--prefer-online'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    }).trim();
  } catch (error: unknown) {
    throw new Error(
      `${name}@${version} is not published on npm (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }
  if (resolved !== version)
    throw new Error(`${name}@${version} is not published on npm (resolved ${resolved})`);
  return resolved;
}
