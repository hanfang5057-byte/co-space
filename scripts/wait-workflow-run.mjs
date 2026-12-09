#!/usr/bin/env node

import { execFileSync } from 'node:child_process';

const [workflow, branch, expectedSha, event, startedAt] = process.argv.slice(2);
if (
  !workflow ||
  !/^[a-z0-9-]+\.yml$/.test(workflow) ||
  branch !== 'main' ||
  !expectedSha ||
  !/^[0-9a-f]{40}$/.test(expectedSha) ||
  event !== 'push' ||
  !startedAt ||
  !Number.isFinite(Date.parse(startedAt))
) {
  throw new Error(
    'usage: node scripts/wait-workflow-run.mjs WORKFLOW.yml main COMMIT_SHA push STARTED_AT',
  );
}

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
      event,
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
      Date.parse(candidate.createdAt) >= Date.parse(startedAt) &&
      'databaseId' in candidate &&
      typeof candidate.databaseId === 'number',
  );
  if (run && typeof run.databaseId === 'number') {
    runId = run.databaseId;
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 5_000));
}

if (runId === undefined) {
  throw new Error(`Timed out waiting for ${workflow} push run on ${expectedSha}`);
}
execFileSync('gh', ['run', 'watch', String(runId), '--exit-status', '--interval', '10'], {
  stdio: 'inherit',
});
