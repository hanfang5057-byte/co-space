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
    identity.pushTaskBranch(process.cwd(), branch);
    console.log('dev-git: pushed ' + branch + ' with ' + identity.actor());
  } else {
    throw new Error('Expected fetch or push');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'dev-git failed');
  process.exitCode = 1;
}
