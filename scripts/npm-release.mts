import { appendFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { compareVersions, parseVersion } from './compare-semver.mts';

const [command] = process.argv.slice(2);

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`npm-release: ${name} is required`);
  return value;
}

function npmView(
  target: string,
  field: string,
  { allowMissing = false }: { allowMissing?: boolean } = {},
): string {
  try {
    return execFileSync('npm', ['view', target, field, '--prefer-online'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error: unknown) {
    const failure =
      error !== null && typeof error === 'object'
        ? (error as { stdout?: unknown; stderr?: unknown; message?: unknown })
        : {};
    const details = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
    if (allowMissing && /E404|404 Not Found|No match found for version/.test(details)) return '';
    throw new Error(
      `npm view ${target} ${field} failed: ${details.trim() || (typeof failure.message === 'string' ? failure.message : 'unexpected failure')}`,
    );
  }
}

function emit(values: Record<string, string>): void {
  appendFileSync(
    required('GITHUB_OUTPUT'),
    `${Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`,
  );
}

function integrity(tarball: string): string {
  return `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;
}

function prepare() {
  const name = required('NPM_PACKAGE');
  const version = required('NPM_VERSION');
  const tarball = required('NPM_TARBALL');
  const release = parseVersion(version);
  const tag = release.prerelease.length ? 'rc' : 'latest';
  const target = `${name}@${version}`;
  const publishedIntegrity = npmView(target, 'dist.integrity', { allowMissing: true });

  if (publishedIntegrity) {
    if (publishedIntegrity !== integrity(tarball)) {
      throw new Error(
        `${target} already exists with different contents; refusing to treat this release as converged.`,
      );
    }
    console.log(`${target} is already published with the expected tarball integrity.`);
    emit({ publish: 'false', tag });
    return;
  }

  const current = npmView(name, `dist-tags.${tag}`, { allowMissing: true });
  if (current && compareVersions(version, current) < 0) {
    throw new Error(
      `Refusing to move the ${tag} dist-tag backwards from ${current} to ${version}.`,
    );
  }
  console.log(`${target} is not on the registry yet; it may publish to ${tag}.`);
  emit({ publish: 'true', tag });
}

async function verify() {
  const name = required('NPM_PACKAGE');
  const version = required('NPM_VERSION');
  const tag = required('NPM_TAG');
  const target = `${name}@${version}`;
  const deadline = Date.now() + 20 * 60_000;
  let delay = 2_000;
  for (let attempt = 1; Date.now() < deadline; attempt += 1) {
    const published = npmView(target, 'version', { allowMissing: true });
    const tagged =
      published === version ? npmView(name, `dist-tags.${tag}`, { allowMissing: true }) : '';
    if (published === version && tagged === version) {
      if (parseVersion(version).prerelease.length) {
        const latest = npmView(name, 'dist-tags.latest', { allowMissing: true });
        if (latest && parseVersion(latest).prerelease.length) {
          throw new Error(
            `The latest dist-tag points at prerelease ${name}@${latest}. Move latest to a stable version with an npm maintainer session.`,
          );
        }
      }
      console.log(`${target} is visible with the expected ${tag} tag.`);
      return;
    }
    console.log(
      `Waiting for ${target} and its ${tag} tag to appear in the npm registry (attempt ${attempt}).`,
    );
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
    delay = Math.min(5_000, Math.round(delay * 1.5));
  }
  throw new Error(
    `${target} was not visible with the expected ${tag} tag after 20 minutes. Check the publish job and npm package settings, resolve the issue, then rerun this workflow.`,
  );
}

try {
  if (command === 'prepare') prepare();
  else if (command === 'verify') await verify();
  else throw new Error('usage: node scripts/npm-release.mts <prepare|verify>');
} catch (error: unknown) {
  console.error(`npm-release: ${error instanceof Error ? error.message : 'unexpected failure'}`);
  process.exitCode = 1;
}
