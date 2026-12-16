import { readFileSync } from 'node:fs';
import { devIdentity, repositoryFromGit } from './identity.mts';

const args = process.argv.slice(2);
const [action = 'get', ...rest] = args;
try {
  const identity = devIdentity({ cwd: process.cwd() });
  const repository = repositoryFromGit(process.cwd());
  if (action === 'get') {
    const path = rest[0];
    if (!path || rest.length !== 1 || !path.startsWith('repos/' + repository + '/'))
      throw new Error('Expected a read path under repos/' + repository + '/');
    console.log(identity.gh(['api', path], { cwd: process.cwd() }));
  } else if (action === 'pr-create') {
    const [issueRaw, head, titleFile, bodyFile] = rest;
    if (!issueRaw || !head || !titleFile || !bodyFile)
      throw new Error('Expected pr-create ISSUE HEAD TITLE_FILE BODY_FILE');
    const issue = Number(issueRaw);
    const title = readFileSync(titleFile, 'utf8').trim();
    const body = readFileSync(bodyFile, 'utf8');
    if (identity.config.repository !== repository) throw new Error('Repository mismatch');
    const created = identity.createTaskPullRequest({
      issue,
      head,
      title,
      body,
      cwd: process.cwd(),
    });
    console.log(JSON.stringify(created, null, 2));
  } else if (action === 'pr-body') {
    const [prRaw, bodyFile] = rest;
    if (!prRaw || !bodyFile) throw new Error('Expected pr-body PR BODY_FILE');
    const pr = Number(prRaw);
    const current = JSON.parse(identity.gh(['api', 'repos/' + repository + '/pulls/' + pr]));
    if (
      current.base?.ref !== 'dev' ||
      !/^codex\/issue-[1-9]\d*$/u.test(current.head?.ref ?? '') ||
      current.state !== 'open' ||
      current.auto_merge != null ||
      current.draft !== false
    )
      throw new Error('Only open non-draft task PRs targeting dev may be edited');
    identity.editPullRequestBody(pr, readFileSync(bodyFile, 'utf8'), process.cwd());
    console.log('dev-gh: updated PR #' + pr);
  } else {
    throw new Error('Expected get, pr-create or pr-body');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'dev-gh failed');
  process.exitCode = 1;
}
