import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installSkill, syncManagedSkill } from '../packages/skill-install/src/index.ts';

const desired = '# CoSpace review\n\nNever invent document ids.\n';
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
/**
 * Real path of the OS temp root: macOS `os.tmpdir()` is `/var/...`, and `/var` is a
 * symlink to `/private/var`. The skill installer deliberately rejects any symlink in
 * the path, so fixtures must start from the resolved root while the symlink cases
 * below keep asserting that protection.
 */
const tempRoot = await realpath(os.tmpdir());

/** A skill directory plus the file paths a test reads back. */
interface Fixture {
  home: string;
  directory: string;
  skillFile: string;
  markerFile: string;
}

/** Create one isolated skill directory, optionally pre-populated. */
async function makeFixture(installed: string | null, marker: string | null): Promise<Fixture> {
  const home = await mkdtemp(path.join(tempRoot, 'cospace-skill-'));
  const directory = path.join(home, '.workbuddy/skills/cospace-review');
  await mkdir(directory, { recursive: true });
  if (installed !== null) await writeFile(path.join(directory, 'SKILL.md'), installed);
  if (marker !== null) {
    await writeFile(
      path.join(directory, '.cospace-install.json'),
      `${JSON.stringify({ schema: 1, sha256: marker }, null, 2)}\n`,
    );
  }
  return {
    home,
    directory,
    skillFile: path.join(directory, 'SKILL.md'),
    markerFile: path.join(directory, '.cospace-install.json'),
  };
}

/** Hidden copies of replaced skill text, in directory order. */
async function backups(fixture: Fixture): Promise<string[]> {
  return (await readdir(fixture.directory)).filter((name) =>
    name.startsWith('.SKILL.md.cospace-bak.'),
  );
}

test('installs a missing copy and records the digest', async () => {
  const fixture = await makeFixture(null, null);
  try {
    assert.equal(await installSkill(fixture.directory, desired), 'installed');
    assert.equal(await readFile(fixture.skillFile, 'utf8'), desired);
    const marker = JSON.parse(await readFile(fixture.markerFile, 'utf8')) as { sha256: string };
    assert.equal(marker.sha256, digest(desired));
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('updates an outdated managed copy and keeps a verified backup', async () => {
  const older = '# an older CoSpace skill\n';
  const fixture = await makeFixture(older, digest(older));
  try {
    assert.equal(await installSkill(fixture.directory, desired), 'updated');
    assert.equal(await readFile(fixture.skillFile, 'utf8'), desired);
    const kept = await backups(fixture);
    assert.equal(kept.length, 1);
    assert.equal(await readFile(path.join(fixture.directory, kept[0]!), 'utf8'), older);
    assert.equal(await installSkill(fixture.directory, desired), 'current');
    assert.equal((await backups(fixture)).length, 1);
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('refuses to replace an edited copy unless asked', async () => {
  const fixture = await makeFixture('my own wording\n', digest('# the installed text\n'));
  try {
    await assert.rejects(installSkill(fixture.directory, desired), /edited or has an invalid/);
    assert.equal(await readFile(fixture.skillFile, 'utf8'), 'my own wording\n');
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('refuses a corrupt marker when the skill text differs', async () => {
  const fixture = await makeFixture('my own wording\n', null);
  try {
    await writeFile(fixture.markerFile, 'not json\n');
    await assert.rejects(installSkill(fixture.directory, desired), /edited or has an invalid/);
    assert.equal(await readFile(fixture.skillFile, 'utf8'), 'my own wording\n');
    assert.equal(await readFile(fixture.markerFile, 'utf8'), 'not json\n');
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('replaces an edited copy on request and keeps the previous text', async () => {
  const fixture = await makeFixture('my own wording\n', digest('# the installed text\n'));
  try {
    assert.equal(
      await installSkill(fixture.directory, desired, { replaceModified: true }),
      'replaced',
    );
    assert.equal(await readFile(fixture.skillFile, 'utf8'), desired);
    const kept = await backups(fixture);
    assert.equal(kept.length, 1);
    assert.equal(
      await readFile(path.join(fixture.directory, kept[0]!), 'utf8'),
      'my own wording\n',
    );
    const marker = JSON.parse(await readFile(fixture.markerFile, 'utf8')) as { sha256: string };
    assert.equal(marker.sha256, digest(desired));
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('adopts an unmanaged copy that already matches without rewriting it', async () => {
  const fixture = await makeFixture(desired, null);
  try {
    assert.equal(await installSkill(fixture.directory, desired), 'current');
    assert.equal((await backups(fixture)).length, 0);
    const marker = JSON.parse(await readFile(fixture.markerFile, 'utf8')) as { sha256: string };
    assert.equal(marker.sha256, digest(desired));
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('repairs a corrupt marker when the skill text already matches', async () => {
  const fixture = await makeFixture(desired, null);
  try {
    await writeFile(fixture.markerFile, '{"schema":1,"sha256":\n');
    assert.equal(await installSkill(fixture.directory, desired), 'current');
    const marker = JSON.parse(await readFile(fixture.markerFile, 'utf8')) as { sha256: string };
    assert.equal(marker.sha256, digest(desired));
    assert.equal(await readFile(fixture.skillFile, 'utf8'), desired);
    assert.equal((await backups(fixture)).length, 0);
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('sync replaces an edited copy only when asked', async () => {
  const fixture = await makeFixture('my own wording\n', digest('# the installed text\n'));
  try {
    assert.equal(await syncManagedSkill(fixture.directory, desired), 'skipped');
    assert.equal(await readFile(fixture.skillFile, 'utf8'), 'my own wording\n');
    assert.equal(
      await syncManagedSkill(fixture.directory, desired, { replaceModified: true }),
      'replaced',
    );
    assert.equal(await readFile(fixture.skillFile, 'utf8'), desired);
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('refuses a symlinked skill directory and leaves its target unchanged', async () => {
  const home = await mkdtemp(path.join(tempRoot, 'cospace-skill-'));
  try {
    const elsewhere = path.join(home, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    await writeFile(path.join(elsewhere, 'SKILL.md'), 'user wording\n');
    await symlink(elsewhere, path.join(home, '.workbuddy'));
    const directory = path.join(home, '.workbuddy/skills/cospace-review');
    await assert.rejects(installSkill(directory, desired), /symbolic link|unsafe/);
    assert.equal(await syncManagedSkill(directory, desired), 'skipped');
    assert.equal(await readFile(path.join(elsewhere, 'SKILL.md'), 'utf8'), 'user wording\n');
    assert.deepEqual(await readdir(elsewhere), ['SKILL.md']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('refuses a skill file symlink pointing outside and leaves its target unchanged', async () => {
  const home = await mkdtemp(path.join(tempRoot, 'cospace-skill-'));
  try {
    const fixture = path.join(home, '.workbuddy/skills/cospace-review');
    await mkdir(fixture, { recursive: true });
    const outside = path.join(home, 'outside-skill.md');
    await writeFile(outside, 'user wording\n');
    await symlink(outside, path.join(fixture, 'SKILL.md'));
    await assert.rejects(installSkill(fixture, desired), /unsafe|symbolic link/);
    assert.equal(await syncManagedSkill(fixture, desired), 'skipped');
    assert.equal(await readFile(outside, 'utf8'), 'user wording\n');
    assert.deepEqual(await readdir(fixture), ['SKILL.md']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
