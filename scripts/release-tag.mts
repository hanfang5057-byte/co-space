#!/usr/bin/env node
/**
 * Verify a prepared release draft and create its annotated approval tag locally.
 *
 * Usage:
 *   npm run release:tag -- <dsh|companion|extension> [version] [--push]
 *
 * The candidate draft must be a draft GitHub Release whose target commit equals
 * the manifest commit and whose downloaded assets match the manifest and GitHub
 * artifact attestations. The local annotated tag is created only after every
 * check passes. Pushing the protected tag remains an explicit approval step.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertProduct,
  assertVersion,
  parseReleaseManifest,
  releaseTag,
  verifyReleaseAssets,
  type ReleaseManifest,
  type ReleaseProduct,
} from './release-manifest.mts';

const root = path.resolve(import.meta.dirname, '..');
const PRODUCT_CONFIG: Readonly<
  Record<ReleaseProduct, { markerPath: string; workflowPath: string; label: string }>
> = {
  dsh: {
    markerPath: 'release/npm-version.json',
    workflowPath: '.github/workflows/prepare-dsh.yml',
    label: 'DSH plugin',
  },
  companion: {
    markerPath: 'release/cospace-companion-version.json',
    workflowPath: '.github/workflows/build-companion.yml',
    label: 'CoSpace Companion',
  },
  extension: {
    markerPath: 'release/browser-extension-version.json',
    workflowPath: '.github/workflows/prepare-browser-extension.yml',
    label: 'CoSpace Browser Extension',
  },
};

export interface ReleaseTagArgs {
  readonly product: ReleaseProduct;
  readonly version?: string;
  readonly push: boolean;
}

export function parseReleaseTagArgs(args: readonly string[]): ReleaseTagArgs {
  let push = false;
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === '--push') {
      push = true;
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`);
    positional.push(arg);
  }
  if (positional.length < 1 || positional.length > 2)
    throw new Error('Usage: npm run release:tag -- <dsh|companion|extension> [version] [--push]');
  const product = assertProduct(positional[0]);
  return {
    product,
    ...(positional[1] === undefined ? {} : { version: assertVersion(positional[1]) }),
    push,
  };
}

export function tagMessage(product: ReleaseProduct, version: string): string {
  return `${PRODUCT_CONFIG[assertProduct(product)].label} ${assertVersion(version)}`;
}

export interface ExpectedCandidate {
  readonly product: ReleaseProduct;
  readonly version: string;
  readonly tag: string;
  readonly commit: string;
}

export function verifyCandidateDirectory(
  directory: string,
  expected: ExpectedCandidate,
): ReleaseManifest {
  const manifest = parseReleaseManifest(
    JSON.parse(readFileSync(path.join(directory, 'release-candidate.json'), 'utf8')),
  );
  verifyReleaseAssets(manifest, directory, expected);
  const expectedFiles = new Set([
    'release-candidate.json',
    ...manifest.assets.map((asset) => asset.name),
  ]);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !expectedFiles.has(entry.name))
      throw new Error(`unexpected candidate file: ${entry.name}`);
  }
  return manifest;
}

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 180_000,
  });
  if (result.error) throw new Error(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n').at(-1) ?? '';
    throw new Error(
      `${command} ${args.slice(0, 2).join(' ')} failed${detail ? `: ${detail}` : ''}`,
    );
  }
  return result.stdout ?? '';
}

function ghToken(env: NodeJS.ProcessEnv): string {
  const configured = env.GH_TOKEN ?? env.GITHUB_TOKEN;
  if (configured) return configured;
  const result = spawnSync('gh', ['auth', 'token'], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout.trim())
    throw new Error('GitHub authentication is required; run `gh auth login` or set GH_TOKEN');
  return result.stdout.trim();
}

function repositoryName(env: NodeJS.ProcessEnv): string {
  const configured = env.GITHUB_REPOSITORY?.trim();
  if (configured) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(configured))
      throw new Error('GITHUB_REPOSITORY must be owner/name');
    return configured;
  }
  const value = run(
    'gh',
    ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
    env,
  ).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value))
    throw new Error('Could not resolve the GitHub repository');
  return value;
}

function releaseView(tag: string, env: NodeJS.ProcessEnv) {
  const raw = run('gh', ['release', 'view', tag, '--json', 'isDraft,targetCommitish'], env);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Could not parse GitHub Release ${tag}`);
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    typeof (parsed as { isDraft?: unknown }).isDraft !== 'boolean' ||
    typeof (parsed as { targetCommitish?: unknown }).targetCommitish !== 'string'
  )
    throw new Error(`Could not read GitHub Release ${tag}`);
  const release = parsed as { isDraft: boolean; targetCommitish: string };
  if (!release.isDraft)
    throw new Error(`Release ${tag} is already public; refusing to tag it again`);
  if (!/^[0-9a-f]{40}$/.test(release.targetCommitish))
    throw new Error(`Release ${tag} target commit is invalid`);
  return release;
}

function main(): void {
  const args = parseReleaseTagArgs(process.argv.slice(2));
  const config = PRODUCT_CONFIG[args.product];
  const version =
    args.version ??
    assertVersion(
      (
        JSON.parse(readFileSync(path.join(root, config.markerPath), 'utf8')) as {
          version?: unknown;
        }
      ).version,
    );
  const tag = releaseTag(args.product, version);

  const baseEnv = { ...process.env, GH_TOKEN: ghToken(process.env) };
  const existingLocal = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], {
    cwd: root,
    encoding: 'utf8',
  });
  if (existingLocal.status === 0)
    throw new Error(`Refusing to overwrite existing local tag ${tag}`);
  const existingRemote = run(
    'git',
    ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`],
    process.env,
  );
  if (existingRemote.trim()) throw new Error(`Refusing to overwrite existing remote tag ${tag}`);

  const release = releaseView(tag, baseEnv);
  const commit = release.targetCommitish;
  const work = mkdtempSync(path.join(tmpdir(), `cospace-release-${tag}-`));
  try {
    run('gh', ['release', 'download', tag, '--dir', work, '--clobber'], baseEnv);
    const manifest = verifyCandidateDirectory(work, {
      product: args.product,
      version,
      tag,
      commit,
    });
    const repository = repositoryName(baseEnv);
    const files = readdirSync(work, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
    for (const file of files) {
      run(
        process.execPath,
        [
          'scripts/verify-release-provenance.mts',
          path.join(work, file),
          repository,
          config.workflowPath,
          'refs/heads/main',
          commit,
        ],
        baseEnv,
      );
      console.log(`Verified provenance: ${file}`);
    }
    console.log(
      `Verified draft ${tag}: ${manifest.assets.length} asset(s), commit ${commit}, provenance from ${config.workflowPath}`,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  run('git', ['fetch', '--no-tags', 'origin', 'main'], process.env);
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', commit, 'origin/main'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (ancestor.error) throw new Error(`git merge-base failed: ${ancestor.error.message}`);
  if (ancestor.status !== 0)
    throw new Error(`Candidate commit ${commit} is not reachable from origin/main`);

  run('git', ['tag', '-a', tag, commit, '-m', tagMessage(args.product, version)], baseEnv);
  console.log(`Created annotated tag ${tag} at ${commit}`);
  if (args.push) {
    run('git', ['push', 'origin', tag], process.env);
    console.log(`Pushed ${tag} to origin`);
  } else {
    console.log(`Push when ready: git push origin ${tag}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`release-tag: ${error instanceof Error ? error.message : 'unexpected failure'}`);
    process.exitCode = 1;
  }
}
