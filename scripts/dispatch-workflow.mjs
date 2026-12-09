#!/usr/bin/env node

import { execFileSync } from 'node:child_process';

const [workflow, branch, expectedSha] = process.argv.slice(2);
if (
  !workflow ||
  !/^[a-z0-9-]+\.yml$/.test(workflow) ||
  !branch ||
  !/^(?:main|dev)$/.test(branch) ||
  !expectedSha ||
  !/^[0-9a-f]{40}$/.test(expectedSha)
) {
  throw new Error('usage: node scripts/dispatch-workflow.mjs WORKFLOW.yml BRANCH COMMIT_SHA');
}

const startedAt = new Date().toISOString();
execFileSync('gh', ['workflow', 'run', workflow, '--ref', branch], { stdio: 'inherit' });

let runId;
for (let attempt = 0; attempt < 60; attempt += 1) {
  const output = execFileSync(
    'gh',
    [
      'run',
      'list',
      '--workflow',
      workflow,
      '--branch',
      branch,
      '--event',
      'workflow_dispatch',
      '--limit',
      '50',
      '--json',
      'databaseId,headSha,createdAt',
    ],
    { encoding: 'utf8' },
  );
  const runs = JSON.parse(output);
  if (!Array.isArray(runs)) throw new Error(`Could not inspect runs for ${workflow}`);
  const run = runs.find(
    (candidate) =>
      candidate !== null &&
      typeof candidate === 'object' &&
      'headSha' in candidate &&
      candidate.headSha === expectedSha &&
      'createdAt' in candidate &&
      typeof candidate.createdAt === 'string' &&
      candidate.createdAt >= startedAt &&
      'databaseId' in candidate &&
      typeof candidate.databaseId === 'number',
  );
  if (run && typeof run.databaseId === 'number') {
    runId = run.databaseId;
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 5_000));
}

if (runId === undefined) throw new Error(`Timed out waiting for ${workflow} to start`);
execFileSync('gh', ['run', 'watch', String(runId), '--exit-status', '--interval', '10'], {
  stdio: 'inherit',
});
