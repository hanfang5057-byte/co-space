/**
 * Repeatable exploratory acceptance example for one running disposable instance.
 *
 * The instance must already be prepared and started with the extension under
 * test loaded. The browser under test's SHA is passed explicitly, so the same
 * workflow can run against a baseline and a pull-request build and each result
 * names its own SHA. All page content is synthetic; the summary keeps only
 * bounded operation outcomes and screenshot digests.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [pr = '', sha = '', run = ''] = process.argv.slice(2);
if (
  !/^[1-9]\d{0,8}$/.test(pr) ||
  !/^[a-f0-9]{40}$/.test(sha) ||
  !/^[a-zA-Z0-9_-]{1,48}$/.test(run)
) {
  console.error('Usage: node scripts/explore-example.mts PR SHA RUN');
  process.exit(2);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const acceptance = path.join(root, 'scripts/acceptance.mts');
let status: 'passed' | 'failed' = 'passed';
let reason = 'ok';
const assertions: { name: string; status: string }[] = [];
const evidence: { name: string; sha256: string }[] = [];
const operations: { operation: string; status: string; reason: string }[] = [];

function page(payload: Record<string, unknown>): Record<string, unknown> {
  const child = spawnSync(
    process.execPath,
    [acceptance, 'page', pr, sha, run, JSON.stringify(payload)],
    { cwd: root, encoding: 'utf8', timeout: 45_000, env: process.env },
  );
  if (child.error) throw new Error('acceptance_failed');
  let result: unknown;
  try {
    result = JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    throw new Error('acceptance_failed');
  }
  if (!result || typeof result !== 'object' || Array.isArray(result))
    throw new Error('acceptance_failed');
  const row = result as Record<string, unknown>;
  if (typeof row.operation === 'string')
    operations.push({
      operation: row.operation,
      status: typeof row.status === 'string' ? row.status : 'unknown',
      reason: typeof row.reason === 'string' ? row.reason : 'unknown',
    });
  for (const item of Array.isArray(row.assertions) ? row.assertions : []) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const assertion = item as Record<string, unknown>;
      if (typeof assertion.name === 'string' && typeof assertion.status === 'string')
        assertions.push({ name: assertion.name, status: assertion.status });
    }
  }
  for (const item of Array.isArray(row.evidence) ? row.evidence : []) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entry = item as Record<string, unknown>;
      if (typeof entry.name === 'string' && typeof entry.sha256 === 'string')
        evidence.push({ name: entry.name, sha256: entry.sha256 });
    }
  }
  if (row.status !== 'passed')
    throw new Error(typeof row.reason === 'string' ? row.reason : 'step_failed');
  return row;
}

try {
  const popup = page({ op: 'open', kind: 'popup' });
  const popupTarget = popup.targetId;
  if (typeof popupTarget !== 'string') throw new Error('missing_target');
  const locatedPopup = page({ op: 'locate', kind: 'popup' });
  if (
    !Array.isArray(locatedPopup.targets) ||
    !locatedPopup.targets.some(
      (item) => item && typeof item === 'object' && 'id' in item && item.id === popupTarget,
    )
  )
    throw new Error('target_missing');
  page({ op: 'wait', target: popupTarget, selector: '#root > *', timeoutMs: 8000 });
  page({ op: 'state', target: popupTarget });
  page({ op: 'screenshot', target: popupTarget, name: 'popup-synthetic' });

  const review = page({ op: 'open', kind: 'review' });
  const reviewTarget = review.targetId;
  if (typeof reviewTarget !== 'string') throw new Error('missing_target');
  const locatedReview = page({ op: 'locate', kind: 'review' });
  if (
    !Array.isArray(locatedReview.targets) ||
    !locatedReview.targets.some(
      (item) => item && typeof item === 'object' && 'id' in item && item.id === reviewTarget,
    )
  )
    throw new Error('target_missing');
  page({ op: 'wait', target: reviewTarget, selector: '#root > *', timeoutMs: 8000 });
  page({ op: 'state', target: reviewTarget });
  page({ op: 'screenshot', target: reviewTarget, name: 'review-synthetic' });

  const synthetic = page({ op: 'open', kind: 'synthetic' });
  const syntheticTarget = synthetic.targetId;
  if (typeof syntheticTarget !== 'string') throw new Error('missing_target');
  page({ op: 'wait', target: syntheticTarget, selector: '#status', timeoutMs: 5000 });
  page({ op: 'type', target: syntheticTarget, selector: '#name', text: 'CoSpace synthetic' });
  page({ op: 'click', target: syntheticTarget, selector: '#apply' });
  page({
    op: 'wait',
    target: syntheticTarget,
    text: 'Submitted: CoSpace synthetic',
    timeoutMs: 5000,
  });
  page({ op: 'state', target: syntheticTarget });
  page({ op: 'screenshot', target: syntheticTarget, name: 'interaction-synthetic' });
} catch (error) {
  status = 'failed';
  reason =
    error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'step_failed';
}

console.log(
  JSON.stringify(
    {
      pr: Number(pr),
      sha,
      run,
      platform: process.platform,
      arch: process.arch,
      scenario: 'exploration-example',
      status,
      reason,
      assertions,
      evidence,
      operations: operations.map((operation) => ({
        operation: operation.operation,
        status: operation.status,
        reason: operation.reason,
      })),
    },
    null,
    2,
  ),
);
if (status === 'failed') process.exitCode = 1;
