/**
 * Create or update the labels used by the autonomous maintenance queue.
 *
 * GitHub has no labels-as-code primitive. Run this once per repository (and
 * again when the table changes), or wire it into a manually dispatched
 * workflow. `--check` reports drift without writing; `--apply` is the default.
 *
 * Usage:
 *   node scripts/agent/labels.mts --check
 *   node scripts/agent/labels.mts --apply
 */
import { execFileSync } from 'node:child_process';

export interface AgentLabel {
  name: string;
  color: string;
  description: string;
}

export const AGENT_LABELS: readonly AgentLabel[] = [
  {
    name: 'agent:ready',
    color: '0e8a16',
    description: 'Ready for the issue-fixing agent to claim.',
  },
  { name: 'agent:in-progress', color: '1d76db', description: 'Claimed by the issue-fixing agent.' },
  {
    name: 'agent:blocked',
    color: 'b60205',
    description: 'The agent cannot proceed; needs a human decision.',
  },
  { name: 'agent:pr-open', color: '5319e7', description: 'The agent opened a PR for review.' },
  { name: 'agent:review', color: 'fbca04', description: 'Ready for the reviewer agent.' },
  {
    name: 'agent:queued',
    color: '1d76db',
    description: 'Review passed; waiting for its turn in the delivery queue.',
  },
  {
    name: 'agent:syncing',
    color: '5319e7',
    description: 'Delivery head is behind dev and must be synchronized before approval.',
  },
  {
    name: 'agent:awaiting-approval',
    color: 'fbca04',
    description: 'Delivery head is waiting for the maintainer approval decision.',
  },
  {
    name: 'agent:changes-requested',
    color: 'd93f0b',
    description: 'The reviewer requested changes.',
  },
  {
    name: 'agent:deferred',
    color: 'f9d0c4',
    description: 'Re-evaluate when the dependency or blocker changes.',
  },
  {
    name: 'agent:batch',
    color: '5319e7',
    description: 'Manually started batch. Human merge only.',
  },
  {
    name: 'agent:merge-ready',
    color: '0e8a16',
    description: 'Reviewed head awaiting human merge.',
  },
  { name: 'risk:low', color: 'c2e0c6', description: 'Low risk.' },
  { name: 'risk:normal', color: 'fbca04', description: 'Normal risk.' },
  { name: 'area:docs', color: 'bfdadc', description: 'Documentation.' },
  { name: 'area:multiple', color: 'bfdadc', description: 'Multiple product surfaces.' },
  { name: 'agent:approved', color: '0e8a16', description: 'The reviewer approved the PR.' },
  { name: 'agent:merged', color: '006b75', description: 'Merged to dev by a human.' },
  {
    name: 'agent:conflict',
    color: 'b60205',
    description: 'The PR conflicts with dev and needs a rebase.',
  },
  {
    name: 'needs-human',
    color: 'd4c5f9',
    description: 'Requires a human decision or verification.',
  },
  {
    name: 'human-approved',
    color: '0e8a16',
    description: 'A human approved protected or high-risk changes.',
  },
  { name: 'risk:high', color: 'b60205', description: 'High-risk change; never auto-merged.' },
  { name: 'do-not-merge', color: '000000', description: 'Blocks every merge until removed.' },
  {
    name: 'release:pending',
    color: 'c2e0c6',
    description: 'Merged to dev and waiting for promotion to main.',
  },
  {
    name: 'tracker',
    color: 'ededed',
    description: 'Tracking issue; never auto-closed by release automation.',
  },
  { name: 'area:dsh', color: 'c5def5', description: 'DSH plugin or host surface.' },
  { name: 'area:extension', color: 'c5def5', description: 'Browser extension surface.' },
  { name: 'area:companion', color: 'c5def5', description: 'Rust Companion surface.' },
  { name: 'area:site', color: 'c5def5', description: 'Site, installers or documentation.' },
  { name: 'area:infra', color: 'c5def5', description: 'CI, release or repository automation.' },
];

const checkOnly = process.argv.includes('--check');
const gh = (args: string[]): string =>
  execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

const listed = JSON.parse(gh(['label', 'list', '--limit', '200', '--json', 'name'])) as unknown;
const existing = new Set(
  Array.isArray(listed)
    ? listed.flatMap((row) =>
        row !== null &&
        typeof row === 'object' &&
        typeof (row as { name?: unknown }).name === 'string'
          ? [(row as { name: string }).name]
          : [],
      )
    : [],
);
const missing = AGENT_LABELS.filter((label) => !existing.has(label.name));
if (checkOnly) {
  for (const label of missing) console.error(`missing label: ${label.name}`);
  console.log(
    `agent-labels: ${AGENT_LABELS.length - missing.length}/${AGENT_LABELS.length} present`,
  );
  if (missing.length > 0) process.exitCode = 1;
} else {
  for (const label of AGENT_LABELS) {
    if (existing.has(label.name) && process.argv.includes('--missing-only')) continue;
    if (existing.has(label.name))
      gh(['label', 'edit', label.name, '--color', label.color, '--description', label.description]);
    else
      gh([
        'label',
        'create',
        label.name,
        '--color',
        label.color,
        '--description',
        label.description,
      ]);
  }
  console.log(`agent-labels: applied ${AGENT_LABELS.length} label(s)`);
}
