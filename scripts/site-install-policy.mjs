import { execFileSync } from 'node:child_process';
import { pinInstallCommands, reviewInstallCommands } from './sync-install-commands.mjs';

const STABLE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export function validateStableSite(html) {
  if (!/npx\s+-y\s+--prefer-online\s+agent-co-space@latest\s+install\s+--agent\s+workbuddy/.test(html) || /agent-co-space@(?!latest\b)[A-Za-z0-9.-]+/.test(html)) throw new Error('Pages must use the Local Server latest channel');
  const match = /dsh plugin add dsh-plugin-space@([^\s<"'`]+)/.exec(html);
  if (!match || !STABLE.test(match[1])) throw new Error('Pages must pin a stable DSH version');
  const review = reviewInstallCommands(html, match[1]);
  if (review.stale.length || review.floating.length || review.missing) throw new Error('Pages contains inconsistent or floating DSH install commands');
  return match[1];
}

export function renderStableSite(html, latest) {
  if (!STABLE.test(latest)) throw new Error('The DSH latest tag must resolve to a stable version');
  const rendered = pinInstallCommands(html, latest);
  if (validateStableSite(rendered) !== latest) throw new Error('Pages did not render the DSH latest version');
  return rendered;
}

export function npmLatest(name) {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const version = execFileSync(command, ['view', `${name}@latest`, 'version', '--prefer-online'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim();
  if (!STABLE.test(version)) throw new Error(`${name} latest does not resolve to a stable version`);
  return version;
}
