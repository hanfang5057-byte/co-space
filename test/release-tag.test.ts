import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  parseReleaseTagArgs,
  tagMessage,
  verifyCandidateDirectory,
} from '../scripts/release-tag.mts';

const commit = 'a'.repeat(40);
const asset = Buffer.from('release-asset');
const sha256 = createHash('sha256').update(asset).digest('hex');
const manifest = {
  schema: 1,
  product: 'extension',
  version: '0.1.9',
  tag: 'extension-v0.1.9',
  commit,
  runUrl: 'https://github.com/hanfang5057-byte/co-space/actions/runs/1',
  assets: [{ name: 'cospace-browser-extension-v0.1.9.zip', sha256, bytes: asset.length }],
  verification: ['Rust Companion end-to-end extension acceptance'],
  migrations: { indexedDb: 4, backupDatabase: 3, backupFormat: 1 },
} as const;

const fixture = (t: { after: (fn: () => void) => void }, mutate?: (directory: string) => void) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'release-tag-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    path.join(directory, 'release-candidate.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  writeFileSync(path.join(directory, manifest.assets[0].name), asset);
  mutate?.(directory);
  return directory;
};

test('release tag arguments accept a product, optional version and explicit push flag', () => {
  assert.deepEqual(parseReleaseTagArgs(['dsh']), {
    product: 'dsh',
    push: false,
  });
  assert.deepEqual(parseReleaseTagArgs(['extension', '0.1.9', '--push']), {
    product: 'extension',
    version: '0.1.9',
    push: true,
  });
  assert.throws(() => parseReleaseTagArgs([]), /Usage:/);
  assert.throws(() => parseReleaseTagArgs(['unknown']), /Unknown release product/);
  assert.throws(() => parseReleaseTagArgs(['dsh', 'latest']), /Invalid release version/);
  assert.throws(() => parseReleaseTagArgs(['dsh', '0.3.6', '--force']), /Unknown option/);
  assert.throws(() => parseReleaseTagArgs(['dsh', '0.3.6', 'extra']), /Usage:/);
});

test('candidate verification checks the manifest, exact files and expected draft identity', (t) => {
  const directory = fixture(t);
  const expected = {
    product: 'extension' as const,
    version: '0.1.9',
    tag: 'extension-v0.1.9',
    commit,
  };
  assert.equal(verifyCandidateDirectory(directory, expected).commit, commit);
  assert.throws(
    () => verifyCandidateDirectory(directory, { ...expected, commit: 'b'.repeat(40) }),
    /Manifest commit does not match/,
  );
  assert.throws(
    () => verifyCandidateDirectory(directory, { ...expected, version: '0.1.10' }),
    /Manifest version does not match/,
  );

  const extra = fixture(t, (dir) => writeFileSync(path.join(dir, 'extra.txt'), 'unexpected'));
  assert.throws(() => verifyCandidateDirectory(extra, expected), /unexpected candidate file/);

  const wrongBytes = fixture(t, (dir) =>
    writeFileSync(path.join(dir, manifest.assets[0].name), 'tampered'),
  );
  assert.throws(
    () => verifyCandidateDirectory(wrongBytes, expected),
    /does not match the candidate manifest/,
  );
});

test('annotated tag messages identify the product and version', () => {
  assert.equal(tagMessage('dsh', '0.3.6'), 'DSH plugin 0.3.6');
  assert.equal(tagMessage('companion', '0.3.8'), 'CoSpace Companion 0.3.8');
  assert.equal(tagMessage('extension', '0.1.9'), 'CoSpace Browser Extension 0.1.9');
});

function copyTagScripts(destination: string): void {
  mkdirSync(path.join(destination, 'scripts'), { recursive: true });
  for (const file of ['release-tag.mts', 'release-manifest.mts']) {
    writeFileSync(
      path.join(destination, 'scripts', file),
      readFileSync(new URL(`../scripts/${file}`, import.meta.url)),
    );
  }
  writeFileSync(
    path.join(destination, 'scripts', 'verify-release-provenance.mts'),
    "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.FAKE_PROVENANCE_LOG, process.argv.slice(2).join('|') + '\\n');\n",
  );
}

function realGitBinary(): string {
  const locator = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(locator, ['git'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const resolved = result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  assert.ok(resolved, 'git executable not found');
  return resolved;
}

function commandFixture(
  t: { after: (fn: () => void) => void },
  options: {
    markerVersion?: string;
    workflow?: string;
    pushUrls?: string;
  } = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), 'release-tag-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  const release = path.join(root, 'release');
  mkdirSync(repo, { recursive: true });
  mkdirSync(remote, { recursive: true });
  mkdirSync(release, { recursive: true });
  copyTagScripts(repo);
  const workflow =
    options.workflow ??
    `name: Release
on:
  push:
    tags:
      - 'extension-v*'
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - run: |
          gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag"
          gh api "repos/$GITHUB_REPOSITORY/git/tags/$tag_sha"
`;
  mkdirSync(path.join(repo, '.github/workflows'), { recursive: true });
  writeFileSync(path.join(repo, '.github/workflows/publish-browser-extension.yml'), workflow);
  mkdirSync(path.join(repo, 'release'), { recursive: true });
  writeFileSync(
    path.join(repo, 'release/browser-extension-version.json'),
    `${JSON.stringify({ version: options.markerVersion ?? '0.1.9' }, null, 2)}\n`,
  );
  const ghScript = path.join(root, 'gh.mjs');
  writeFileSync(
    ghScript,
    `import { appendFileSync, cpSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'release' && args[1] === 'view') {
  process.stdout.write(process.env.FAKE_RELEASE_JSON);
} else if (args[0] === 'release' && args[1] === 'download') {
  const dir = args[args.indexOf('--dir') + 1];
  cpSync(process.env.FAKE_RELEASE_DIR, dir, { recursive: true });
} else {
  process.exit(2);
}
`,
  );
  const gitScript = path.join(root, 'git.mjs');
  writeFileSync(
    gitScript,
    `import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_GIT_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'remote' && args[1] === 'get-url') {
  const urls = args.includes('--push')
    ? process.env.FAKE_GIT_PUSH_URLS
    : process.env.FAKE_GIT_FETCH_URLS;
  process.stdout.write(urls.split(',').join('\\n') + '\\n');
  process.exit(0);
}
const result = spawnSync(process.env.REAL_GIT, args, { stdio: 'inherit' });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
`,
  );
  const git = (args: string[]) => {
    const result = spawnSync(process.env.REAL_GIT ?? 'git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`);
    return result.stdout.trim();
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'release@example.test']);
  git(['config', 'user.name', 'Release Test']);
  git(['add', '.']);
  git(['commit', '-qm', 'candidate']);
  const candidate = git(['rev-parse', 'HEAD']);
  writeFileSync(path.join(repo, 'later.txt'), 'main advanced\n');
  git(['add', 'later.txt']);
  git(['commit', '-qm', 'later main']);
  git(['init', '-q', '--bare', remote]);
  git(['remote', 'add', 'origin', pathToFileURL(remote).href]);
  git(['push', '-q', 'origin', 'main']);
  const assetName = 'cospace-browser-extension-v0.1.9.zip';
  const asset = Buffer.from('fixture release bytes');
  const sha = createHash('sha256').update(asset).digest('hex');
  writeFileSync(path.join(release, assetName), asset);
  writeFileSync(
    path.join(release, 'release-candidate.json'),
    `${JSON.stringify(
      {
        schema: 1,
        product: 'extension',
        version: '0.1.9',
        tag: 'extension-v0.1.9',
        commit: candidate,
        runUrl: 'https://github.com/owner/repo/actions/runs/1',
        assets: [{ name: assetName, sha256: sha, bytes: asset.length }],
        verification: ['test'],
        migrations: {},
      },
      null,
      2,
    )}\n`,
  );
  const ghLog = path.join(root, 'gh.log');
  const gitLog = path.join(root, 'git.log');
  const provenanceLog = path.join(root, 'provenance.log');
  writeFileSync(ghLog, '');
  writeFileSync(gitLog, '');
  writeFileSync(provenanceLog, '');
  const env = {
    ...process.env,
    COSPACE_RELEASE_TAG_GH_SCRIPT: ghScript,
    COSPACE_RELEASE_TAG_GIT_SCRIPT: gitScript,
    GH_TOKEN: 'fixture-token',
    REAL_GIT: realGitBinary(),
    FAKE_GH_LOG: ghLog,
    FAKE_GIT_LOG: gitLog,
    FAKE_PROVENANCE_LOG: provenanceLog,
    FAKE_GIT_FETCH_URLS: 'https://github.com/owner/repo.git',
    FAKE_GIT_PUSH_URLS: options.pushUrls ?? 'https://github.com/owner/repo.git',
    FAKE_RELEASE_JSON: JSON.stringify({ isDraft: true, targetCommitish: candidate }),
    FAKE_RELEASE_DIR: release,
  };
  const run = (args: string[]) =>
    spawnSync(process.execPath, [path.join(repo, 'scripts/release-tag.mts'), ...args], {
      cwd: repo,
      env,
      encoding: 'utf8',
    });
  const tagExists = () =>
    spawnSync(
      process.env.REAL_GIT ?? 'git',
      ['rev-parse', '--verify', '--quiet', 'refs/tags/extension-v0.1.9'],
      {
        cwd: repo,
        encoding: 'utf8',
      },
    ).status === 0;
  const remoteTags = () => git(['ls-remote', '--tags', remote]);
  const localTagInfo = () => ({
    type: git(['cat-file', '-t', 'refs/tags/extension-v0.1.9']),
    commit: git(['rev-parse', 'refs/tags/extension-v0.1.9^{commit}']),
  });
  return {
    repo,
    candidate,
    run,
    tagExists,
    remoteTags,
    localTagInfo,
    readGhLog: () => readFileSync(ghLog, 'utf8'),
    readGitLog: () => readFileSync(gitLog, 'utf8'),
    readProvenanceLog: () => readFileSync(provenanceLog, 'utf8'),
    git,
  };
}

test('release:tag rejects a candidate whose commit has the legacy non-triggering publisher', (t) => {
  const fixture = commandFixture(t, {
    workflow:
      'name: Release\non:\n  workflow_dispatch:\n    inputs:\n      tag:\n        type: string\n',
  });
  const result = fixture.run(['extension', '0.1.9']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tag trigger|publisher/i);
  assert.equal(fixture.tagExists(), false);
  assert.equal(fixture.remoteTags(), '');
  assert.equal(fixture.readProvenanceLog(), '');
  assert.match(fixture.readGhLog(), /--repo/);
});

test('release:tag rejects a candidate commit whose marker disagrees with the requested version', (t) => {
  const fixture = commandFixture(t, { markerVersion: '0.1.8' });
  const result = fixture.run(['extension', '0.1.9']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /marker/i);
  assert.equal(fixture.tagExists(), false);
  assert.equal(fixture.remoteTags(), '');
  assert.equal(fixture.readProvenanceLog(), '');
});

test('release:tag rejects mismatched effective Git fetch and push GitHub targets before any tag', (t) => {
  const fixture = commandFixture(t, { pushUrls: 'https://github.com/other/repo.git' });
  const result = fixture.run(['extension', '0.1.9']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fetch.*push|push.*fetch|mismatch/i);
  assert.equal(fixture.tagExists(), false);
  assert.equal(fixture.remoteTags(), '');
  assert.equal(fixture.readProvenanceLog(), '');
  assert.equal(fixture.readGhLog(), '');
});

test('release:tag rejects real Git URL rewrites that resolve away from GitHub', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'release-tag-rewrite-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  mkdirSync(repo, { recursive: true });
  mkdirSync(remote, { recursive: true });
  copyTagScripts(repo);
  const git = (args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'release@example.test']);
  git(['config', 'user.name', 'Release Test']);
  writeFileSync(path.join(repo, 'file.txt'), 'fixture\n');
  git(['add', '.']);
  git(['commit', '-qm', 'fixture']);
  git(['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
  git([
    'config',
    `url.${pathToFileURL(remote).href}.insteadOf`,
    'https://github.com/owner/repo.git',
  ]);
  const result = spawnSync(
    process.execPath,
    [path.join(repo, 'scripts/release-tag.mts'), 'extension', '0.1.9'],
    {
      cwd: repo,
      env: { ...process.env, GH_TOKEN: 'fixture-token' },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /GitHub repository/i);
  assert.notEqual(
    spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/tags/extension-v0.1.9'], {
      cwd: repo,
      encoding: 'utf8',
    }).status,
    0,
  );
});

test('release:tag verifies the draft, creates an annotated local tag, and only pushes with --push', (t) => {
  const fixture = commandFixture(t);

  const verified = fixture.run(['extension', '0.1.9']);
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /Verified draft extension-v0\.1\.9/);
  assert.match(verified.stdout, /git push origin extension-v0\.1\.9/);
  assert.equal(fixture.tagExists(), true);
  assert.deepEqual(fixture.localTagInfo(), { type: 'tag', commit: fixture.candidate });
  assert.equal(fixture.remoteTags(), '');
  assert.match(fixture.readGhLog(), /"release","view","extension-v0\.1\.9","--repo","owner\/repo"/);
  assert.match(
    fixture.readGhLog(),
    /"release","download","extension-v0\.1\.9","--repo","owner\/repo"/,
  );
  assert.match(fixture.readGitLog(), /"remote","get-url","--all","origin"/);
  assert.match(fixture.readGitLog(), /"remote","get-url","--push","--all","origin"/);
  assert.match(
    fixture.readProvenanceLog(),
    /owner\/repo\|\.github\/workflows\/prepare-browser-extension\.yml\|refs\/heads\/main/,
  );

  fixture.git(['tag', '-d', 'extension-v0.1.9']);
  const pushed = fixture.run(['extension', '0.1.9', '--push']);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.match(pushed.stdout, /Pushed extension-v0\.1\.9 to origin/);
  assert.deepEqual(fixture.localTagInfo(), { type: 'tag', commit: fixture.candidate });
  assert.match(fixture.remoteTags(), /refs\/tags\/extension-v0\.1\.9$/m);
});
