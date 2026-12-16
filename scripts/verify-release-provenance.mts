#!/usr/bin/env node
/**
 * Verify a candidate file has a GitHub artifact attestation created by the
 * expected workflow, from the expected main commit.
 *
 * The GitHub Attestations API is authoritative for attestations stored in the
 * repository. We check the signed statement payload and then the workflow run
 * it names, avoiding a dependency on the public Sigstore TUF service during a
 * release.
 */
import { sha256File } from './release-manifest.mts';

export interface ExpectedProvenance {
  readonly repository: string;
  readonly workflowPath: string;
  readonly ref: string;
}

export interface ProvenanceCandidate {
  readonly runId: number;
  readonly workflowPath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nested(value: unknown, ...keys: string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * Return the workflow run named by a matching provenance statement, or null if
 * the statement does not match this repository, workflow, ref and artifact.
 */
export function matchingProvenanceRun(
  payloadValue: unknown,
  expected: ExpectedProvenance,
  digest: string,
): ProvenanceCandidate | null {
  if (!isRecord(payloadValue)) return null;
  if (payloadValue.predicateType !== 'https://slsa.dev/provenance/v1') return null;
  const subjects = payloadValue.subject;
  if (
    !Array.isArray(subjects) ||
    !subjects.some(
      (subject) =>
        nested(subject, 'digest', 'sha256') === digest &&
        typeof nested(subject, 'name') === 'string',
    )
  )
    return null;
  const workflow = nested(
    payloadValue,
    'predicate',
    'buildDefinition',
    'externalParameters',
    'workflow',
  );
  if (!isRecord(workflow)) return null;
  if (
    workflow.path !== expected.workflowPath ||
    workflow.ref !== expected.ref ||
    workflow.repository !== `https://github.com/${expected.repository}`
  )
    return null;
  const invocation = nested(payloadValue, 'predicate', 'runDetails', 'metadata', 'invocationId');
  if (typeof invocation !== 'string') return null;
  const prefix = `https://github.com/${expected.repository}/actions/runs/`;
  if (!invocation.startsWith(prefix)) return null;
  const parts = invocation.slice(prefix.length).split('/');
  if (parts.length !== 3 || parts[1] !== 'attempts') return null;
  if (!/^\d+$/.test(parts[0]!) || !/^\d+$/.test(parts[2]!)) return null;
  const runId = Number(parts[0]);
  if (!Number.isSafeInteger(runId) || runId <= 0) return null;
  return { runId, workflowPath: workflow.path };
}

async function githubJson(url: string, token: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status} for ${url}`);
  return (await response.json()) as unknown;
}

async function verifyFile(
  file: string,
  expected: ExpectedProvenance,
  commit: string,
  token: string,
): Promise<void> {
  const digest = sha256File(file);
  const response = await githubJson(
    `https://api.github.com/repos/${expected.repository}/attestations/sha256:${digest}`,
    token,
  );
  if (!isRecord(response) || !Array.isArray(response.attestations))
    throw new Error(`Invalid attestation response for ${file}`);
  const checked = new Set<number>();
  for (const attestation of response.attestations) {
    const encoded = nested(attestation, 'bundle', 'dsseEnvelope', 'payload');
    if (typeof encoded !== 'string') continue;
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as unknown;
    } catch {
      continue;
    }
    const candidate = matchingProvenanceRun(payload, expected, digest);
    if (!candidate || checked.has(candidate.runId)) continue;
    checked.add(candidate.runId);
    const run = await githubJson(
      `https://api.github.com/repos/${expected.repository}/actions/runs/${candidate.runId}`,
      token,
    );
    if (
      isRecord(run) &&
      run.head_sha === commit &&
      typeof run.path === 'string' &&
      run.path.replace(/^\//, '') === expected.workflowPath
    ) {
      process.stdout.write(`Verified provenance ${candidate.runId} for ${file}\n`);
      return;
    }
  }
  throw new Error(
    `${file} has no GitHub attestation for ${expected.workflowPath} at ${commit} on ${expected.ref}`,
  );
}

const [file, repository, workflowPath, ref, commit] = process.argv.slice(2);
const commitSha = commit ?? '';
if (!file || !repository || !workflowPath || !ref || !/^[0-9a-f]{40}$/.test(commitSha)) {
  console.error(
    'Usage: verify-release-provenance.mts <file> <owner/repo> <workflow-path> <ref> <commit>',
  );
  process.exitCode = 1;
} else {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (!token) {
    console.error('GH_TOKEN or GITHUB_TOKEN is required');
    process.exitCode = 1;
  } else {
    try {
      await verifyFile(file, { repository, workflowPath, ref }, commitSha, token);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
