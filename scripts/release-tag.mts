#!/usr/bin/env node
/**
 * Verify a prepared release draft and create its annotated approval tag locally.
 *
 * Usage:
 *   npm run release:tag -- <dsh|companion|extension> [version] [--push]
 *
 * The candidate draft must be a draft GitHub Release whose target commit equals
 * the manifest commit, whose downloaded files match the manifest and GitHub
 * artifact attestations, and whose commit contains the matching version marker
 * and a tag-triggered publisher workflow. The local annotated tag is created
 * only after every check passes; pushing the protected tag remains an explicit
 * approval step.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
  Record<
    ReleaseProduct,
    {
      markerPath: string;
      prepareWorkflowPath: string;
      publishWorkflowPath: string;
      tagPrefix: string;
      label: string;
    }
  >
> = {
  dsh: {
    markerPath: 'release/npm-version.json',
    prepareWorkflowPath: '.github/workflows/prepare-dsh.yml',
    publishWorkflowPath: '.github/workflows/publish-dsh.yml',
    tagPrefix: 'dsh-v',
    label: 'DSH plugin',
  },
  companion: {
    markerPath: 'release/cospace-companion-version.json',
    prepareWorkflowPath: '.github/workflows/build-companion.yml',
    publishWorkflowPath: '.github/workflows/publish-companion.yml',
    tagPrefix: 'companion-v',
    label: 'CoSpace Companion',
  },
  extension: {
    markerPath: 'release/browser-extension-version.json',
    prepareWorkflowPath: '.github/workflows/prepare-browser-extension.yml',
    publishWorkflowPath: '.github/workflows/publish-browser-extension.yml',
    tagPrefix: 'extension-v',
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

export function parseGitHubRepository(remote: string): string {
  const normalized = remote
    .trim()
    .replace(/\/+$/u, '')
    .replace(/\.git$/u, '');
  const match =
    /^(?:https?:\/\/|ssh:\/\/)(?:[^@/]+@)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(
      normalized,
    ) ?? /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(normalized);
  if (!match) throw new Error('Git origin must point to a GitHub repository in owner/name form');
  return `${match[1]}/${match[2]}`;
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

function gitConfigValues(key: string): string[] {
  const result = spawnSync('git', ['config', '--get-all', key], { cwd: root, encoding: 'utf8' });
  if (result.error) throw new Error(`git config failed: ${result.error.message}`);
  if (result.status === 1) return [];
  if (result.status !== 0) throw new Error(`git config could not read ${key}`);
  return result.stdout
    .split(/\r?\n/u)
    .map((value) => value.trim())
    .filter(Boolean);
}

function releaseRepository(): string {
  const fetchUrls = gitConfigValues('remote.origin.url');
  if (fetchUrls.length !== 1) throw new Error('Git remote origin must have exactly one fetch URL');
  const fetchRepository = parseGitHubRepository(fetchUrls[0]!);
  const configuredPushUrls = gitConfigValues('remote.origin.pushurl');
  const pushRepositories = (configuredPushUrls.length > 0 ? configuredPushUrls : fetchUrls).map(
    parseGitHubRepository,
  );
  if (pushRepositories.some((repository) => repository !== fetchRepository))
    throw new Error(
      `Git fetch target ${fetchRepository} and push target(s) ${pushRepositories.join(', ')} mismatch`,
    );
  return fetchRepository;
}

function releaseView(tag: string, repository: string, env: NodeJS.ProcessEnv) {
  const raw = run(
    'gh',
    ['release', 'view', tag, '--repo', repository, '--json', 'isDraft,targetCommitish'],
    env,
  );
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
  if (!/^[0-9a-f]{40}$/u.test(release.targetCommitish))
    throw new Error(`Release ${tag} target commit is invalid`);
  return release;
}

function commitFile(commit: string, file: string): string {
  const result = spawnSync('git', ['show', `${commit}:${file}`], { cwd: root, encoding: 'utf8' });
  if (result.error) throw new Error(`git show failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`Candidate commit ${commit} is missing ${file}`);
  return result.stdout;
}

/** Reject candidates whose commit cannot publish through its own tag workflow. */
export function verifyCandidateCommit(
  commit: string,
  product: ReleaseProduct,
  version: string,
): void {
  const config = PRODUCT_CONFIG[assertProduct(product)];
  let marker: unknown;
  try {
    marker = JSON.parse(commitFile(commit, config.markerPath));
  } catch {
    throw new Error(`Candidate commit ${commit} marker ${config.markerPath} is not valid JSON`);
  }
  if (
    marker === null ||
    typeof marker !== 'object' ||
    Array.isArray(marker) ||
    typeof (marker as { version?: unknown }).version !== 'string' ||
    (marker as { version: string }).version !== version
  )
    throw new Error(
      `Candidate commit ${commit} marker version in ${config.markerPath} does not match ${version}`,
    );
  const workflow = commitFile(commit, config.publishWorkflowPath);
  const trigger = new RegExp(
    `(?:^|\\n)on:\\s*\\n\\s*push:\\s*\\n\\s*tags:\\s*\\n\\s*-\\s*['"]?${config.tagPrefix}\\*['"]?\\s*(?:\\n|$)`,
    'u',
  );
  if (!trigger.test(workflow))
    throw new Error(
      `Candidate commit ${commit} publisher does not have the ${config.tagPrefix}* tag trigger`,
    );
  if (
    workflow.includes('git cat-file -t') ||
    !workflow.includes('git/ref/tags/') ||
    !workflow.includes('git/tags/')
  )
    throw new Error(
      `Candidate commit ${commit} publisher does not verify annotated tags through GitHub API`,
    );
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
  const repository = releaseRepository();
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

  const release = releaseView(tag, repository, baseEnv);
  const commit = release.targetCommitish;
  run('git', ['fetch', '--no-tags', 'origin', 'main'], process.env);
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', commit, 'origin/main'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (ancestor.error) throw new Error(`git merge-base failed: ${ancestor.error.message}`);
  if (ancestor.status !== 0)
    throw new Error(`Candidate commit ${commit} is not reachable from origin/main`);
  verifyCandidateCommit(commit, args.product, version);

  const work = mkdtempSync(path.join(tmpdir(), `cospace-release-${tag}-`));
  try {
    run(
      'gh',
      ['release', 'download', tag, '--repo', repository, '--dir', work, '--clobber'],
      baseEnv,
    );
    const manifest = verifyCandidateDirectory(work, {
      product: args.product,
      version,
      tag,
      commit,
    });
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
          config.prepareWorkflowPath,
          'refs/heads/main',
          commit,
        ],
        baseEnv,
      );
      console.log(`Verified provenance: ${file}`);
    }
    console.log(
      `Verified draft ${tag}: ${manifest.assets.length} asset(s), commit ${commit}, provenance from ${config.prepareWorkflowPath}`,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  run('git', ['tag', '-a', tag, commit, '-m', tagMessage(args.product, version)], process.env);
  console.log(`Created annotated tag ${tag} at ${commit}`);
  if (args.push) {
    run('git', ['push', 'origin', tag], process.env);
    console.log(`Pushed ${tag} to origin`);
  } else {
    console.log(`Push when ready: git push origin ${tag}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`release-tag: ${error instanceof Error ? error.message : 'unexpected failure'}`);
    process.exitCode = 1;
  }
}
