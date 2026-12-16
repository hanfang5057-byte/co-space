import { devIdentity } from './identity.mts';
import { run } from './github.mts';

const [action = 'push'] = process.argv.slice(2);
try {
  const identity = devIdentity({ cwd: process.cwd() });
  if (action === 'fetch') {
    identity.fetch(process.cwd());
    console.log('dev-git: fetched origin');
  } else if (action === 'push') {
    const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!/^codex\/issue-[1-9]\d*$/u.test(branch))
      throw new Error('Push is only allowed from a codex/issue-N branch');
    const issue = Number(branch.slice('codex/issue-'.length));
    const state = JSON.parse(
      identity.gh([
        'api',
        'repos/{owner}/{repo}/contents/delivery.json?ref=cospace-delivery-state',
        '-H',
        'Accept: application/vnd.github.raw+json',
      ]),
    ) as { adopted?: boolean; tasks?: unknown };
    const tasks = Array.isArray(state.tasks) ? state.tasks : [];
    const authorized = tasks.some((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
      const task = row as Record<string, unknown>;
      return (
        task.issue === issue &&
        task.owner === identity.actor() &&
        typeof task.until === 'number' &&
        task.until > Date.now() &&
        !task.result &&
        ['develop', 'repair', 'sync'].includes(String(task.kind))
      );
    });
    if (state.adopted !== true || !authorized)
      throw new Error('No active authorized task lease for ' + branch);
    identity.pushTaskBranch(process.cwd(), branch);
    console.log('dev-git: pushed ' + branch + ' with ' + identity.actor());
  } else {
    throw new Error('Expected fetch or push');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'dev-git failed');
  process.exitCode = 1;
}
