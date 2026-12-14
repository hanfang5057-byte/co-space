import { readFileSync } from 'node:fs';
import { parseClosingIssueNumbers } from './release-issues.mts';
import { readGuardInput, requiresHumanApproval } from './pr-guard.mts';

/**
 * The single issue a PR closes. The approval gate reads that issue's labels so
 * `risk:high` is part of the task, not only a PR label added after the gate ran.
 */
export function linkedIssueNumber(body: string): number | null {
  const ids = parseClosingIssueNumbers(body);
  return ids.length === 1 ? ids[0]! : null;
}

function read(path: string) {
  return readGuardInput(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

const mode = process.argv[2];
if (import.meta.main && mode) {
  try {
    if (mode === '--issue') {
      const file = process.argv[3];
      const input = file ? read(file) : null;
      const issue = input ? linkedIssueNumber(input.body) : null;
      if (issue === null) throw new Error('Expected one linked issue');
      console.log(String(issue));
    } else {
      const input = read(mode);
      if (!input) throw new Error('Invalid PR data');
      console.log(requiresHumanApproval(input) ? 'true' : 'false');
    }
  } catch (error) {
    console.error(`agent-approval: ${error instanceof Error ? error.message : 'invalid PR data'}`);
    process.exitCode = 2;
  }
}
