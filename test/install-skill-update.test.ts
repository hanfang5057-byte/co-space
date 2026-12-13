import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

/** Build a download site with a fake Companion archive and the published skill. */
async function createSandbox(): Promise<Sandbox> {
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
  await writeFile(fakeBinary, '#!/bin/sh\nexit 0\n');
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

test('installer updates an outdated managed copy instead of keeping it', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    const older = '# an older CoSpace skill\n';
    await writeCopy(sandbox, older, digest(older));
    const result = await install(sandbox);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
    assert.equal((await readMarker(sandbox)).sha256, digest(desired));
    assert.match(result.stdout, /Installed the CoSpace skill for \.workbuddy/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test(
  'installer replaces a copy edited after install and keeps the previous text',
  { skip },
  async () => {
    const sandbox = await createSandbox();
    try {
      await writeCopy(sandbox, 'my own wording\n', digest('# the text CoSpace installed\n'));
      const result = await install(sandbox);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
      const kept = await backups(sandbox);
      assert.equal(kept.length, 1);
      assert.equal(
        await readFile(path.join(sandbox.skillDir, kept[0]!), 'utf8'),
        'my own wording\n',
      );
      assert.match(result.stderr, /Kept the previous skill at/);
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test('installer replaces a copy an older installer left without a marker', { skip }, async () => {
  const sandbox = await createSandbox();
  try {
    await writeCopy(sandbox, 'hand written instructions\n', null);
    const result = await install(sandbox);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
    const kept = await backups(sandbox);
    assert.equal(kept.length, 1);
    assert.equal(
      await readFile(path.join(sandbox.skillDir, kept[0]!), 'utf8'),
      'hand written instructions\n',
    );
    assert.equal((await readMarker(sandbox)).sha256, digest(desired));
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

test('both installers record and respect the managed-copy marker', () => {
  for (const relative of ['install/install.sh', 'install/install.ps1']) {
    const text = readFileSync(path.join(root, relative), 'utf8');
    assert.match(text, /\.cospace-install\.json/, relative);
    // A replaced copy is kept, never dropped, so a user edit is recoverable.
    assert.match(text, /cospace-bak/, relative);
    // The old unconditional skip is what left an outdated copy in place forever.
    assert.doesNotMatch(text, /Kept your edited skill/, relative);
  }
});
