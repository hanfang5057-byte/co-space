import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  readlink,
  symlink,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installer = path.join(root, 'install/install.sh');
const desired = cospaceReviewSkill();
const VERSION = '9.9.9';
const EXTENSION_ID = 'a'.repeat(32);
const digest = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/** The shim below resolves `file://` URLs locally, so the test never uses the network. */
const FAKE_CURL = `#!/bin/sh
out=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    --connect-timeout|--max-time|--retry|--retry-delay) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
[ -n "$out" ] && [ -n "$url" ] || exit 2
src=\${url#file://}
[ -f "$src" ] || exit 22
cp "$src" "$out"
`;

interface Sandbox {
  root: string;
  home: string;
  skillDir: string;
}

interface ShimOptions {
  /** Make `cp` fail whenever the installer writes a hidden backup. */
  failBackup?: boolean;
  /** Make `mv` fail when it would replace the managed SKILL.md. */
  failReplace?: boolean;
  /** Make `mv` fail when it would replace the install marker. */
  failMarker?: boolean;
  /** Make the available SHA-256 tool fail only for the Skill file. */
  failSkillHash?: boolean;
}

/** Build a download site with a fake Companion archive and the published skill. */
async function createSandbox(failing = false, shims: ShimOptions = {}): Promise<Sandbox> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-install-'));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  const shim = path.join(root, 'shim');
  for (const directory of [home, tmp, bin, shim]) {
    await mkdir(directory, { recursive: true });
  }
  await mkdir(path.join(home, '.workbuddy'), { recursive: true });

  const platform = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${
    process.arch === 'arm64' ? 'arm64' : 'x64'
  }`;
  const archiveName = `cospace-companion-${platform}.tar.gz`;
  const versionDir = path.join(root, 'site/downloads/browser-companion', VERSION);
  await mkdir(versionDir, { recursive: true });
  const fakeBinary = path.join(bin, 'cospace-companion');
  if (failing && process.env.COSPACE_TEST_BINARY)
    await copyFile(process.env.COSPACE_TEST_BINARY, fakeBinary);
  else if (failing) await writeFile(fakeBinary, '#!/bin/sh\nexit 1\n');
  else await writeFile(fakeBinary, '#!/bin/sh\nexit 0\n');
  await chmod(fakeBinary, 0o755);
  const archive = path.join(versionDir, archiveName);
  const tar = spawnSync('tar', ['-czf', archive, '-C', bin, 'cospace-companion'], {
    encoding: 'utf8',
  });
  assert.equal(tar.status, 0, tar.stderr);
  await writeFile(`${archive}.sha256`, `${digest(await readFile(archive))}  ${archiveName}\n`);

  const skill = path.join(versionDir, 'skills/cospace-review/SKILL.md');
  await mkdir(path.dirname(skill), { recursive: true });
  await writeFile(skill, desired);
  await writeFile(`${skill}.sha256`, `${digest(desired)}  SKILL.md\n`);

  const curl = path.join(shim, 'curl');
  await writeFile(curl, FAKE_CURL);
  await chmod(curl, 0o755);

  const realTool = (name: string): string =>
    spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
  if (shims.failBackup) {
    const cp = realTool('cp');
    assert.ok(cp, 'the backup-failure test needs cp');
    await writeFile(
      path.join(shim, 'cp'),
      `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    *".SKILL.md.cospace-bak."*) exit 1 ;;
  esac
done
exec "${cp}" "$@"
`,
    );
    await chmod(path.join(shim, 'cp'), 0o755);
  }
  if (shims.failReplace) {
    const mv = realTool('mv');
    assert.ok(mv, 'the replace-failure test needs mv');
    await writeFile(
      path.join(shim, 'mv'),
      `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    */skills/cospace-review/SKILL.md) exit 1 ;;
  esac
done
exec "${mv}" "$@"
`,
    );
    await chmod(path.join(shim, 'mv'), 0o755);
  }
  if (shims.failMarker) {
    const mv = realTool('mv');
    assert.ok(mv, 'the marker-failure test needs mv');
    await writeFile(
      path.join(shim, 'mv'),
      `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    */.cospace-install.json) exit 1 ;;
  esac
done
exec "${mv}" "$@"
`,
    );
    await chmod(path.join(shim, 'mv'), 0o755);
  }
  if (shims.failSkillHash) {
    const sha256sum = realTool('sha256sum');
    const shasum = sha256sum ? '' : realTool('shasum');
    const tool = sha256sum ? 'sha256sum' : 'shasum';
    const real = sha256sum || shasum;
    assert.ok(real, 'the skill-checksum failure test needs a SHA-256 tool');
    await writeFile(
      path.join(shim, tool),
      `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    *SKILL.md*) exit 1 ;;
  esac
done
exec "${real}" "$@"
`,
    );
    await chmod(path.join(shim, tool), 0o755);
  }

  return { root, home, skillDir: path.join(home, '.workbuddy/skills/cospace-review') };
}

/** Run the real installer against the sandbox site. */
async function install(
  sandbox: Sandbox,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const result = spawnSync(
    'sh',
    [installer, '--version', VERSION, '--extension-id', EXTENSION_ID],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: sandbox.home,
        XDG_CONFIG_HOME: path.join(sandbox.home, '.config'),
        XDG_DATA_HOME: path.join(sandbox.home, '.local/share'),
        COSPACE_SITE_BASE: `file://${path.join(sandbox.root, 'site')}`,
        PATH: `${path.join(sandbox.root, 'shim')}:${process.env.PATH ?? ''}`,
        TMPDIR: path.join(sandbox.root, 'tmp'),
      },
    },
  );
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/** Write a pre-existing installed copy, with a marker digest or none at all. */
async function writeCopy(
  sandbox: Sandbox,
  text: string,
  markerDigest: string | null,
): Promise<void> {
  await mkdir(sandbox.skillDir, { recursive: true });
  await writeFile(path.join(sandbox.skillDir, 'SKILL.md'), text);
  if (markerDigest !== null) {
    await writeFile(
      path.join(sandbox.skillDir, '.cospace-install.json'),
      `${JSON.stringify({ schema: 1, sha256: markerDigest }, null, 2)}\n`,
    );
  }
}

/** Read the install marker, failing when it is absent or not the expected shape. */
async function readMarker(sandbox: Sandbox): Promise<{ schema: number; sha256: string }> {
  const marker = JSON.parse(
    await readFile(path.join(sandbox.skillDir, '.cospace-install.json'), 'utf8'),
  ) as { schema: number; sha256: string };
  assert.equal(marker.schema, 1);
  assert.match(marker.sha256, /^[a-f0-9]{64}$/);
  return marker;
}

/** Hidden copies of the replaced skill text, in directory order. */
async function backups(sandbox: Sandbox): Promise<string[]> {
  return (await readdir(sandbox.skillDir)).filter((name) =>
    name.startsWith('.SKILL.md.cospace-bak.'),
  );
}

const shAvailable = spawnSync('sh', ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0;
const tarAvailable = spawnSync('tar', ['--version'], { stdio: 'ignore' }).error === undefined;
const skip =
  process.platform === 'win32'
    ? 'install.sh targets macOS and Linux'
    : !shAvailable || !tarAvailable
      ? 'the installer needs sh and tar'
      : false;

test('installer records a managed copy so a later run may update it', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    const result = await install(sandbox);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
    assert.equal((await readMarker(sandbox)).sha256, digest(desired));
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test(
  'installer updates an outdated managed copy and keeps a verified backup',
  { skip },
  async () => {
    const sandbox = await createSandbox();
    try {
      const older = '# an older CoSpace skill\n';
      await writeCopy(sandbox, older, digest(older));
      const result = await install(sandbox);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
      assert.equal((await readMarker(sandbox)).sha256, digest(desired));
      const kept = await backups(sandbox);
      assert.equal(kept.length, 1);
      assert.equal(await readFile(path.join(sandbox.skillDir, kept[0]!), 'utf8'), older);
      assert.match(result.stdout, /Installed the CoSpace skill for \.workbuddy/);
      const again = await install(sandbox);
      assert.equal(again.status, 0, again.stderr);
      assert.match(again.stdout, /CoSpace skill is current for \.workbuddy/);
      assert.equal((await backups(sandbox)).length, 1);
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test('installer keeps a copy edited after install and explains it', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    await writeCopy(sandbox, 'my own wording\n', digest('# the text CoSpace installed\n'));
    const markerPath = path.join(sandbox.skillDir, '.cospace-install.json');
    const originalMarker = await readFile(markerPath, 'utf8');
    for (let run = 0; run < 2; run += 1) {
      const result = await install(sandbox);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'),
        'my own wording\n',
      );
      assert.equal(await readFile(markerPath, 'utf8'), originalMarker);
      assert.equal((await backups(sandbox)).length, 0);
      assert.match(result.stderr, /install marker is missing or invalid/);
      assert.doesNotMatch(result.stdout, /Installed the CoSpace skill/);
    }
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test('installer keeps a markerless copy with different content', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    await writeCopy(sandbox, 'hand written instructions\n', null);
    const markerPath = path.join(sandbox.skillDir, '.cospace-install.json');
    for (let run = 0; run < 2; run += 1) {
      const result = await install(sandbox);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'),
        'hand written instructions\n',
      );
      await assert.rejects(lstat(markerPath), { code: 'ENOENT' });
      assert.equal((await backups(sandbox)).length, 0);
      assert.match(result.stderr, /install marker is missing or invalid/);
      assert.doesNotMatch(result.stdout, /Installed the CoSpace skill/);
    }
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test('installer adopts an identical copy that has no marker yet', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    await writeCopy(sandbox, desired, null);
    const result = await install(sandbox);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await readMarker(sandbox)).sha256, digest(desired));
    assert.match(result.stdout, /CoSpace skill is current for \.workbuddy/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test('installer keeps a copy with a corrupt marker', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    await writeCopy(sandbox, 'hand written instructions\n', null);
    const markerPath = path.join(sandbox.skillDir, '.cospace-install.json');
    await writeFile(markerPath, '{"schema":1\n');
    const result = await install(sandbox);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'),
      'hand written instructions\n',
    );
    assert.equal(await readFile(markerPath, 'utf8'), '{"schema":1\n');
    assert.equal((await backups(sandbox)).length, 0);
    assert.match(result.stderr, /install marker is missing or invalid/);
    assert.doesNotMatch(result.stdout, /Installed the CoSpace skill/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test(
  'installer repairs a corrupt marker when the skill text already matches',
  { skip },
  async () => {
    const sandbox = await createSandbox();
    try {
      await writeCopy(sandbox, desired, null);
      const markerPath = path.join(sandbox.skillDir, '.cospace-install.json');
      await writeFile(markerPath, '{"schema":1\n');
      const result = await install(sandbox);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
      assert.equal((await readMarker(sandbox)).sha256, digest(desired));
      assert.equal((await backups(sandbox)).length, 0);
      assert.match(result.stdout, /CoSpace skill is current for \.workbuddy/);
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test('installer skips a symlinked skill file without touching its target', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    await mkdir(sandbox.skillDir, { recursive: true });
    const outside = path.join(sandbox.root, 'outside-skill.md');
    await writeFile(outside, 'user wording\n');
    await symlink(outside, path.join(sandbox.skillDir, 'SKILL.md'));
    const result = await install(sandbox);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(outside, 'utf8'), 'user wording\n');
    await assert.rejects(lstat(path.join(sandbox.skillDir, '.cospace-install.json')), {
      code: 'ENOENT',
    });
    assert.equal((await backups(sandbox)).length, 0);
    assert.match(result.stderr, /symbolic link/);
    assert.doesNotMatch(result.stdout, /Installed the CoSpace skill/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test('installer treats each Agent copy independently', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    const older = '# an older CoSpace skill\n';
    await writeCopy(sandbox, older, digest(older));

    const editedDir = path.join(sandbox.home, '.claude/skills/cospace-review');
    await mkdir(editedDir, { recursive: true });
    await writeFile(path.join(editedDir, 'SKILL.md'), 'my claude wording\n');
    await writeFile(
      path.join(editedDir, '.cospace-install.json'),
      `${JSON.stringify({ schema: 1, sha256: digest('original claude text\n') }, null, 2)}\n`,
    );

    const markerlessDir = path.join(sandbox.home, '.cursor/skills/cospace-review');
    await mkdir(markerlessDir, { recursive: true });
    await writeFile(path.join(markerlessDir, 'SKILL.md'), 'cursor own text\n');

    await mkdir(path.join(sandbox.home, '.agents'), { recursive: true });
    const result = await install(sandbox);
    assert.equal(result.status, 0, result.stderr);

    assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
    assert.equal((await readMarker(sandbox)).sha256, digest(desired));
    assert.equal((await backups(sandbox)).length, 1);

    assert.equal(await readFile(path.join(editedDir, 'SKILL.md'), 'utf8'), 'my claude wording\n');
    assert.equal(
      (await readMarker({ ...sandbox, skillDir: editedDir })).sha256,
      digest('original claude text\n'),
    );
    assert.equal((await backups({ ...sandbox, skillDir: editedDir })).length, 0);

    assert.equal(await readFile(path.join(markerlessDir, 'SKILL.md'), 'utf8'), 'cursor own text\n');
    await assert.rejects(lstat(path.join(markerlessDir, '.cospace-install.json')), {
      code: 'ENOENT',
    });

    const freshDir = path.join(sandbox.home, '.agents/skills/cospace-review');
    assert.equal(await readFile(path.join(freshDir, 'SKILL.md'), 'utf8'), desired);
    assert.equal((await readMarker({ ...sandbox, skillDir: freshDir })).sha256, digest(desired));
    assert.match(result.stderr, /Kept the existing CoSpace skill for \.claude/);
    assert.match(result.stderr, /Kept the existing CoSpace skill for \.cursor/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test(
  'installer reports a verified-backup failure, preserves both files and retries',
  { skip },
  async () => {
    const sandbox = await createSandbox(false, { failBackup: true });
    try {
      const older = '# an older CoSpace skill\n';
      await writeCopy(sandbox, older, digest(older));
      const markerPath = path.join(sandbox.skillDir, '.cospace-install.json');
      const originalMarker = await readFile(markerPath, 'utf8');
      const result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), older);
      assert.equal(await readFile(markerPath, 'utf8'), originalMarker);
      assert.equal((await backups(sandbox)).length, 0);
      assert.match(result.stderr, /backup could not be verified/);
      assert.match(result.stderr, /Companion binary and browser registration completed/);
      assert.match(
        result.stdout,
        /CoSpace skill summary: installed=0, current=0, skipped=0, failed=1/,
      );
      assert.doesNotMatch(result.stdout, /Installed the CoSpace skill/);

      await rm(path.join(sandbox.root, 'shim/cp'), { force: true });
      const retry = await install(sandbox);
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
      assert.equal((await readMarker(sandbox)).sha256, digest(desired));
      assert.equal((await backups(sandbox)).length, 1);
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'installer reports a replacement failure, leaves the original and retries',
  { skip },
  async () => {
    const sandbox = await createSandbox(false, { failReplace: true });
    try {
      const older = '# an older CoSpace skill\n';
      await writeCopy(sandbox, older, digest(older));
      const markerPath = path.join(sandbox.skillDir, '.cospace-install.json');
      const originalMarker = await readFile(markerPath, 'utf8');
      const result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), older);
      assert.equal(await readFile(markerPath, 'utf8'), originalMarker);
      assert.match(result.stderr, /replacement could not be written/);
      assert.match(result.stdout, /failed=1/);
      assert.doesNotMatch(result.stdout, /Installed the CoSpace skill/);
      const kept = await backups(sandbox);
      assert.equal(kept.length, 1);
      assert.equal(await readFile(path.join(sandbox.skillDir, kept[0]!), 'utf8'), older);

      await rm(path.join(sandbox.root, 'shim/mv'), { force: true });
      const retry = await install(sandbox);
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
      assert.equal((await readMarker(sandbox)).sha256, digest(desired));
      assert.ok((await backups(sandbox)).length >= 1);
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'installer restores the previous copy after marker failure and retries',
  { skip },
  async () => {
    const sandbox = await createSandbox(false, { failMarker: true });
    try {
      const older = '# an older CoSpace skill\n';
      await writeCopy(sandbox, older, digest(older));
      const markerPath = path.join(sandbox.skillDir, '.cospace-install.json');
      const originalMarker = await readFile(markerPath, 'utf8');
      const result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), older);
      assert.equal(await readFile(markerPath, 'utf8'), originalMarker);
      assert.equal((await backups(sandbox)).length, 1);
      assert.match(result.stderr, /Could not record the CoSpace skill install marker/);
      assert.match(result.stderr, /Restored the previous CoSpace skill/);
      assert.match(result.stdout, /failed=1/);
      assert.doesNotMatch(result.stdout, /Installed the CoSpace skill/);

      await rm(path.join(sandbox.root, 'shim/mv'), { force: true });
      const retry = await install(sandbox);
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
      assert.equal((await readMarker(sandbox)).sha256, digest(desired));
      assert.ok((await backups(sandbox)).length >= 1);
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'installer reports skill download and checksum failures without writing a skill, then retries',
  { skip },
  async () => {
    const sandbox = await createSandbox();
    try {
      const versionDir = path.join(sandbox.root, 'site/downloads/browser-companion', VERSION);
      const skillPath = path.join(versionDir, 'skills/cospace-review/SKILL.md');
      const checksumPath = `${skillPath}.sha256`;
      const published = await readFile(skillPath);
      const publishedChecksum = await readFile(checksumPath);
      const installed = path.join(sandbox.skillDir, 'SKILL.md');
      const marker = path.join(sandbox.skillDir, '.cospace-install.json');

      await rm(skillPath);
      let result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Could not download the CoSpace skill/);
      assert.match(result.stderr, /Companion binary and browser registration completed/);
      assert.match(
        result.stdout,
        /CoSpace skill summary: installed=0, current=0, skipped=0, failed=1/,
      );
      await assert.rejects(lstat(installed), { code: 'ENOENT' });
      await assert.rejects(lstat(marker), { code: 'ENOENT' });

      await writeFile(skillPath, published);
      await writeFile(checksumPath, '');
      result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /checksum file is empty or invalid/);
      await assert.rejects(lstat(installed), { code: 'ENOENT' });

      await writeFile(checksumPath, `${'0'.repeat(64)}  SKILL.md\n`);
      result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /checksum does not match the downloaded file/);
      await assert.rejects(lstat(installed), { code: 'ENOENT' });

      await writeFile(checksumPath, publishedChecksum);
      const retry = await install(sandbox);
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(await readFile(installed, 'utf8'), desired);
      assert.equal((await readMarker(sandbox)).sha256, digest(desired));
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test('installer reports skill checksum calculation failure and retries', { skip }, async () => {
  const sandbox = await createSandbox(false, { failSkillHash: true });
  try {
    const installed = path.join(sandbox.skillDir, 'SKILL.md');
    const result = await install(sandbox);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Could not calculate the CoSpace skill checksum/);
    assert.match(result.stdout, /failed=1/);
    await assert.rejects(lstat(installed), { code: 'ENOENT' });

    await rm(path.join(sandbox.root, 'shim/sha256sum'), { force: true });
    await rm(path.join(sandbox.root, 'shim/shasum'), { force: true });
    const retry = await install(sandbox);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(await readFile(installed, 'utf8'), desired);
    assert.equal((await readMarker(sandbox)).sha256, digest(desired));
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test('installer reports that no supported assistant directory was found', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    await rm(path.join(sandbox.home, '.workbuddy'), { recursive: true, force: true });
    const result = await install(sandbox);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stderr,
      /No supported assistant directory was found; the CoSpace skill was not installed/,
    );
    assert.match(
      result.stdout,
      /CoSpace skill summary: installed=0, current=0, skipped=0, failed=0/,
    );
    await assert.rejects(lstat(path.join(sandbox.skillDir, 'SKILL.md')), { code: 'ENOENT' });
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test(
  'installer treats an unreadable marker on update as a failure and preserves both files',
  { skip },
  async () => {
    const sandbox = await createSandbox();
    try {
      const older = '# an older CoSpace skill\n';
      await writeCopy(sandbox, older, digest(older));
      const markerPath = path.join(sandbox.skillDir, '.cospace-install.json');
      const originalMarker = await readFile(markerPath, 'utf8');
      await chmod(markerPath, 0o000);
      const result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Could not read the existing CoSpace skill install marker/);
      assert.match(result.stdout, /failed=1/);
      assert.doesNotMatch(result.stdout, /Installed the CoSpace skill/);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), older);
      assert.equal((await backups(sandbox)).length, 0);
      await chmod(markerPath, 0o600);
      assert.equal(await readFile(markerPath, 'utf8'), originalMarker);

      const retry = await install(sandbox);
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
      assert.equal((await readMarker(sandbox)).sha256, digest(desired));
    } finally {
      await chmod(path.join(sandbox.skillDir, '.cospace-install.json'), 0o600).catch(() => {});
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'installer treats an unreadable marker on a current copy as a failure and retries',
  { skip },
  async () => {
    const sandbox = await createSandbox();
    try {
      await writeCopy(sandbox, desired, digest(desired));
      const markerPath = path.join(sandbox.skillDir, '.cospace-install.json');
      const originalMarker = await readFile(markerPath, 'utf8');
      await chmod(markerPath, 0o000);
      const result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Could not read the existing CoSpace skill install marker/);
      assert.match(result.stdout, /failed=1/);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
      await chmod(markerPath, 0o600);
      assert.equal(await readFile(markerPath, 'utf8'), originalMarker);

      const retry = await install(sandbox);
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal((await readMarker(sandbox)).sha256, digest(desired));
    } finally {
      await chmod(path.join(sandbox.skillDir, '.cospace-install.json'), 0o600).catch(() => {});
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'installer removes an unowned fresh copy after marker failure and retries',
  { skip },
  async () => {
    const sandbox = await createSandbox(false, { failMarker: true });
    try {
      const installed = path.join(sandbox.skillDir, 'SKILL.md');
      const marker = path.join(sandbox.skillDir, '.cospace-install.json');
      const result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Could not record the CoSpace skill install marker/);
      assert.match(result.stderr, /removed the unowned copy for retry/);
      assert.match(result.stdout, /failed=1/);
      await assert.rejects(lstat(installed), { code: 'ENOENT' });
      await assert.rejects(lstat(marker), { code: 'ENOENT' });

      await rm(path.join(sandbox.root, 'shim/mv'), { force: true });
      const retry = await install(sandbox);
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(await readFile(installed, 'utf8'), desired);
      assert.equal((await readMarker(sandbox)).sha256, digest(desired));
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test('both installers record and respect the managed-copy marker', () => {
  for (const relative of ['install/install.sh', 'install/install.ps1']) {
    const text = readFileSync(path.join(root, relative), 'utf8');
    assert.match(text, /\.cospace-install\.json/, relative);
    // A replaced copy is kept, never dropped, so a user edit is recoverable.
    assert.match(text, /cospace-bak/, relative);
    // The old unconditional skip is what left an outdated copy in place forever.
    assert.doesNotMatch(text, /Kept your edited skill/, relative);
    assert.match(text, /install marker is missing or invalid/, relative);
    assert.match(text, /backup could not be verified/, relative);
    assert.match(text, /symbolic link/, relative);
    assert.match(text, /CoSpace skill summary:/, relative);
    assert.match(text, /No supported assistant directory was found/, relative);
    assert.match(text, /browser registration was not completed/, relative);
    assert.match(text, /Could not read the existing CoSpace skill install marker/, relative);
  }
});

test(
  'registration failure preserves the entry and version bytes on first install, upgrade and retry',
  { skip },
  async (t) => {
    const sandbox = await createSandbox(true);
    t.after(() => rm(sandbox.root, { recursive: true, force: true }));
    const root = path.join(
      sandbox.home,
      process.platform === 'darwin' ? '.cospace-companion' : '.local/share/cospace-companion',
    );
    const file = path.join(
      sandbox.home,
      process.platform === 'darwin'
        ? 'Library/Application Support/Google/Chrome'
        : '.config/google-chrome',
      'NativeMessagingHosts/com.cospace.review_bridge.json',
    );
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{}');
    const entry = path.join(root, 'bin/cospace-companion');
    const target = path.join(root, 'versions', VERSION, 'cospace-companion');
    for (const version of ['', '1.0.0', VERSION]) {
      const old = path.join(root, 'versions', version, 'cospace-companion');
      if (version) {
        await mkdir(path.dirname(old), { recursive: true });
        await mkdir(path.dirname(entry), { recursive: true });
        await writeFile(old, 'previous', { mode: 0o700 });
        await symlink(old, entry);
      }
      const result = await install(sandbox);
      assert.notEqual(result.status, 0);
      assert.doesNotMatch(result.stdout, /is installed at/);
      if (version) {
        assert.equal(await readlink(entry), old);
        assert.equal(await readFile(old, 'utf8'), 'previous');
        await rm(entry);
      } else await assert.rejects(lstat(entry), { code: 'ENOENT' });
      if (version !== VERSION) await assert.rejects(lstat(target), { code: 'ENOENT' });
      assert.equal(await readFile(file, 'utf8'), '{}');
      assert.match(result.stderr, /Skill not run/);
    }
    if (process.env.COSPACE_TEST_BINARY) {
      await rm(file);
      for (let i = 0; i < 2; i++) assert.equal((await install(sandbox)).status, 0);
      assert.equal((await readFile(file, 'utf8')).split(EXTENSION_ID).length, 2);
    }
  },
);
