#!/usr/bin/env node
/**
 * Trigger the EdgeOne Makers production deployment only from trusted events.
 *
 * Automatic runs accept site-path pushes to `main`, successful Companion
 * publishers for this repository triggered by pushing a canonical release tag
 * whose annotated tag still points at the published commit, or manual runs from
 * `main`. The deploy hook URL is read from a secret and never logged.
 */
import { readFile } from 'node:fs/promises';
import { parseReleaseTag, type ReleaseProduct } from './release-manifest.mts';

const WORKFLOWS: Readonly<Record<ReleaseProduct, { name: string; path: string }>> = {
  dsh: { name: 'Release: DSH plugin', path: '.github/workflows/publish-dsh.yml' },
  extension: {
    name: 'Release: Browser extension',
    path: '.github/workflows/publish-browser-extension.yml',
  },
  companion: { name: 'Release: Companion', path: '.github/workflows/publish-companion.yml' },
};
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

interface JsonRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRepository(value: unknown): string {
  if (typeof value !== 'string' || !REPOSITORY.test(value)) {
    throw new Error('Invalid repository identity');
  }
  return value;
}

function timeoutMs(): number {
  const raw = process.env.EDGEONE_DEPLOY_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 30_000;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 600_000) {
    throw new Error('EDGEONE_DEPLOY_TIMEOUT_MS must be a positive integer up to 600000');
  }
  return parsed;
}

async function githubJson(pathname: string, token: string | undefined): Promise<unknown> {
  const api = (process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/+$/, '');
  const response = await fetch(`${api}${pathname}`, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'cospace-site-deploy',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}`);
  return response.json();
}

async function verifyReleaseTag(repository: string, tag: string, commit: string): Promise<void> {
  const token = process.env.GITHUB_TOKEN || undefined;
  const ref = await githubJson(
    `/repos/${repository}/git/ref/tags/${encodeURIComponent(tag)}`,
    token,
  );
  if (
    !isRecord(ref) ||
    !isRecord(ref.object) ||
    ref.object.type !== 'tag' ||
    typeof ref.object.sha !== 'string'
  ) {
    throw new Error('Release tag must be an annotated tag');
  }
  const annotated = await githubJson(
    `/repos/${repository}/git/tags/${encodeURIComponent(ref.object.sha)}`,
    token,
  );
  if (
    !isRecord(annotated) ||
    annotated.tag !== tag ||
    !isRecord(annotated.object) ||
    annotated.object.type !== 'commit' ||
    annotated.object.sha !== commit
  ) {
    throw new Error('Release tag does not point at the published commit');
  }
}

async function validateTrigger(): Promise<string> {
  const repository = requireRepository(process.env.GITHUB_REPOSITORY);
  const eventName = process.env.GITHUB_EVENT_NAME;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error('GITHUB_EVENT_PATH is missing');
  let event: unknown;
  try {
    event = JSON.parse(await readFile(eventPath, 'utf8'));
  } catch {
    throw new Error('GitHub event payload is unreadable');
  }
  if (
    !isRecord(event) ||
    !isRecord(event.repository) ||
    event.repository.full_name !== repository
  ) {
    throw new Error('Event repository does not match GITHUB_REPOSITORY');
  }

  if (eventName === 'push') {
    if (process.env.GITHUB_REF !== 'refs/heads/main' || event.ref !== 'refs/heads/main') {
      throw new Error('Automatic site deployment is allowed only from refs/heads/main');
    }
    if (typeof event.after !== 'string' || !COMMIT.test(event.after)) {
      throw new Error('Push event is missing a full commit SHA');
    }
    return 'site changes on main';
  }
  if (eventName === 'workflow_dispatch') {
    if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_REF_TYPE !== 'branch') {
      throw new Error('Manual site deployment is allowed only from refs/heads/main');
    }
    return 'manual main retry';
  }
  if (eventName !== 'workflow_run') throw new Error('Unsupported deployment trigger event');

  const run = event.workflow_run;
  if (!isRecord(run)) throw new Error('Workflow run payload is missing');
  if (run.event !== 'push') throw new Error('Release workflow run was not triggered by a tag push');
  if (run.conclusion !== 'success') throw new Error('Release workflow run did not succeed');
  if (!isRecord(run.head_repository) || run.head_repository.full_name !== repository) {
    throw new Error('Release workflow run repository does not match this repository');
  }
  if (typeof run.head_branch !== 'string' || typeof run.head_sha !== 'string') {
    throw new Error('Release workflow run is missing its tag or commit');
  }
  if (!COMMIT.test(run.head_sha)) throw new Error('Release workflow commit is not a full SHA');

  let parsed: ReturnType<typeof parseReleaseTag>;
  try {
    parsed = parseReleaseTag(run.head_branch);
  } catch {
    throw new Error('Release workflow run does not name a canonical product release tag');
  }
  if (parsed.product !== 'companion') {
    throw new Error('Only Companion releases change the published site');
  }
  const expected = WORKFLOWS[parsed.product];
  if (run.name !== expected.name || run.path !== expected.path) {
    throw new Error('Release tag does not match the publishing workflow');
  }
  await verifyReleaseTag(repository, run.head_branch, run.head_sha);
  return `${run.head_branch} published by ${expected.name}`;
}

async function postDeployHook(): Promise<void> {
  const raw = process.env.EDGEONE_DEPLOY_HOOK_URL;
  if (!raw) throw new Error('EDGEONE_DEPLOY_HOOK_URL repository secret is not configured');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('EDGEONE_DEPLOY_HOOK_URL is not a valid URL');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    (url.protocol !== 'https:' && !LOOPBACK.has(url.hostname))
  ) {
    throw new Error('EdgeOne deploy hook must use HTTPS');
  }
  const limit = timeoutMs();
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(limit),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error('EdgeOne deploy hook request timed out');
    }
    throw new Error('EdgeOne deploy hook request failed');
  }
  if (!response.ok) throw new Error(`EdgeOne deploy hook returned HTTP ${response.status}`);
}

try {
  const reason = await validateTrigger();
  await postDeployHook();
  console.log(`Triggered EdgeOne Makers deployment after ${reason}.`);
} catch (error) {
  console.error(`::error::${error instanceof Error ? error.message : 'Site deployment failed'}`);
  process.exitCode = 1;
}
