import { execFileSync } from 'node:child_process';

const repositoryEnv = process.env.GITHUB_REPOSITORY;
const branchEnv = process.env.RELEASE_METADATA_BRANCH;
const titleEnv = process.env.RELEASE_METADATA_TITLE;
const bodyEnv = process.env.RELEASE_METADATA_BODY;
const filesValue: unknown = JSON.parse(process.env.RELEASE_METADATA_FILES || '[]');
const timeoutMinutes = Number(process.env.RELEASE_METADATA_TIMEOUT_MINUTES || 60);

if (
  !/^[\w.-]+\/[\w.-]+$/.test(repositoryEnv || '') ||
  !/^automation\/[a-z0-9.-]+$/.test(branchEnv || '') ||
  !titleEnv ||
  !bodyEnv ||
  !Array.isArray(filesValue) ||
  !filesValue.length ||
  filesValue.some(
    (file: unknown) =>
      typeof file !== 'string' || file.startsWith('/') || file.split('/').includes('..'),
  ) ||
  !Number.isInteger(timeoutMinutes) ||
  timeoutMinutes < 1
) {
  throw new Error(
    'Repository, automation branch, PR details, metadata paths, and a valid timeout are required',
  );
}
const repository = repositoryEnv!;
const branch = branchEnv!;
const title = titleEnv!;
const body = bodyEnv!;
const files = filesValue as string[];

const currentBranch = execFileSync('git', ['branch', '--show-current'], {
  encoding: 'utf8',
}).trim();
if (currentBranch !== branch)
  throw new Error(`Expected checked-out branch ${branch}, found ${currentBranch}`);
execFileSync('git', ['fetch', 'origin', 'main'], { stdio: 'inherit' });

const remoteBranch = execFileSync(
  'git',
  ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`],
  { encoding: 'utf8' },
).trim();
if (remoteBranch) {
  execFileSync('git', ['fetch', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`], {
    stdio: 'inherit',
  });
}

const changed = execFileSync('git', ['status', '--porcelain', '--', ...files], {
  encoding: 'utf8',
}).trim();
if (changed) {
  execFileSync('git', ['add', '--', ...files], { stdio: 'inherit' });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=github-actions[bot]',
      '-c',
      'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'commit',
      '-m',
      title,
    ],
    { stdio: 'inherit' },
  );
}
let metadataDiffersFromMain = false;
try {
  execFileSync('git', ['diff', '--quiet', 'origin/main', '--', ...files], { stdio: 'ignore' });
} catch (error: unknown) {
  const code =
    error !== null && typeof error === 'object' && 'status' in error ? error.status : undefined;
  if (code === 1) metadataDiffersFromMain = true;
  else throw error;
}
if (metadataDiffersFromMain) {
  execFileSync('git', ['push', '--force-with-lease', 'origin', `HEAD:refs/heads/${branch}`], {
    stdio: 'inherit',
  });
}

const [owner] = repository.split('/');
const findPullRequests = () =>
  JSON.parse(
    execFileSync(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        repository,
        '--base',
        'main',
        '--head',
        `${owner}:${branch}`,
        '--state',
        'open',
        '--json',
        'number,url',
      ],
      { encoding: 'utf8' },
    ),
  );

const waitForPullRequest = async () => {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const pullRequests = findPullRequests();
    if (pullRequests.length) return pullRequests;
    if (Date.now() >= deadline) return [];
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
};

let pullRequests = findPullRequests();
if (!pullRequests.length) {
  if (!metadataDiffersFromMain) {
    console.log(`No metadata changes or open pull request for ${branch}.`);
    process.exit(0);
  }
  try {
    const created = execFileSync(
      'gh',
      [
        'pr',
        'create',
        '--repo',
        repository,
        '--base',
        'main',
        '--head',
        branch,
        '--title',
        title,
        '--body',
        body,
      ],
      { encoding: 'utf8' },
    ).trim();
    process.stdout.write(`${created}\n`);
    const number = created.match(/\/pull\/(\d+)\/?$/)?.[1];
    if (number) pullRequests = [{ number: Number(number), url: created }];
  } catch (createError: unknown) {
    console.log(
      `Pull request creation failed (${createError instanceof Error ? createError.message : 'unexpected failure'}); checking whether ${branch} already has an open PR.`,
    );
  }
  if (!pullRequests.length) pullRequests = await waitForPullRequest();
}
if (pullRequests.length !== 1)
  throw new Error(
    `Expected one open metadata pull request for ${branch}, found ${pullRequests.length}`,
  );

const pullRequest = pullRequests[0];
execFileSync(
  'gh',
  ['pr', 'merge', String(pullRequest.number), '--repo', repository, '--auto', '--squash'],
  { stdio: 'inherit' },
);
const deadline = Date.now() + timeoutMinutes * 60_000;
let delay = 2_000;
while (Date.now() < deadline) {
  const state = JSON.parse(
    execFileSync(
      'gh',
      [
        'pr',
        'view',
        String(pullRequest.number),
        '--repo',
        repository,
        '--json',
        'state,mergedAt,url',
      ],
      { encoding: 'utf8' },
    ),
  );
  if (state.mergedAt) {
    console.log(`Merged metadata pull request ${state.url}.`);
    // The sync branch exists only for this pull request. Remove it once merged so
    // repeated releases do not leave `automation/*` refs behind; another run
    // deleting it first is not a failure.
    try {
      execFileSync('git', ['push', 'origin', '--delete', branch], { stdio: 'inherit' });
    } catch {
      console.log(`Branch ${branch} was already removed.`);
    }
    process.exit(0);
  }
  if (state.state === 'CLOSED')
    throw new Error(`Metadata pull request was closed without merging: ${state.url}`);
  const remaining = deadline - Date.now();
  if (remaining <= 0) break;
  await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
  delay = Math.min(5_000, Math.round(delay * 1.5));
}
throw new Error(`Timed out waiting for required checks and automatic merge: ${pullRequest.url}`);
