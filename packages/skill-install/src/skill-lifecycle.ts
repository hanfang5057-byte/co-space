import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

interface InstallMarker {
  schema: 1;
  sha256: string;
}

/** State of the generated skill relative to an Agent's installed copy. */
export type SkillInstallState =
  'missing' | 'current' | 'outdated' | 'modified' | 'unmanaged' | 'unsafe';

/** Options that decide how an edited copy is treated. */
export interface InstallSkillOptions {
  /**
   * Replace a managed copy edited after install instead of refusing.
   *
   * A stale skill changes what the Agent does, so product updates may overwrite it;
   * a verified backup of the replaced text is kept beside the new `SKILL.md` and is
   * never deleted.
   */
  replaceModified?: boolean;
}

/**
 * Inspect the skill at one explicit Agent skill directory.
 *
 * A marker proves ownership only while its digest matches `SKILL.md`. A copy whose
 * text already matches the desired skill can gain a correct marker, but different
 * text with a missing or invalid marker stays `modified` and is preserved by default.
 */
export async function inspectSkillInstall(
  directory: string,
  desiredSkill: string,
): Promise<SkillInstallState> {
  const safe = await ensureSafePath(directory, false);
  if (!safe) return 'unsafe';
  const skillPath = path.join(directory, 'SKILL.md');
  const markerPath = path.join(directory, '.cospace-install.json');
  if (!(await ensureSafeFile(skillPath)) || !(await ensureSafeFile(markerPath))) return 'unsafe';
  const [skill, markerBytes] = await Promise.all([
    readOptional(skillPath),
    readOptional(markerPath),
  ]);
  const marker = parseMarker(markerBytes);
  if (!skill && !markerBytes) return 'missing';
  if (skill && skill.toString('utf8') === desiredSkill)
    return marker && digest(skill) === marker.sha256 ? 'current' : 'unmanaged';
  if (!skill || !marker || digest(skill) !== marker.sha256) return 'modified';
  return 'outdated';
}

/** Install or update a managed skill; edited copies need {@link InstallSkillOptions.replaceModified}. */
export async function installSkill(
  directory: string,
  desiredSkill: string,
  options: InstallSkillOptions = {},
): Promise<'installed' | 'updated' | 'replaced' | 'current'> {
  if (!path.isAbsolute(directory)) throw new Error('Skill installation path must be absolute.');
  if (!desiredSkill) throw new Error('Skill content is empty.');
  if (!(await ensureSafePath(directory, false)))
    throw new Error('Skill installation path contains a symbolic link or non-directory.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await ensureSafePath(directory, true)))
    throw new Error('Skill installation path contains a symbolic link or non-directory.');

  const skillPath = path.join(directory, 'SKILL.md');
  const markerPath = path.join(directory, '.cospace-install.json');
  if (!(await ensureSafeFile(skillPath)) || !(await ensureSafeFile(markerPath)))
    throw new Error('Skill installation files are unsafe.');
  const [beforeSkill, beforeMarker] = await Promise.all([
    readOptional(skillPath),
    readOptional(markerPath),
  ]);
  const state = await inspectSkillInstall(directory, desiredSkill);
  if (state === 'unsafe') throw new Error('Skill installation path is unsafe.');
  if (state === 'modified' && options.replaceModified !== true)
    throw new Error('The existing CoSpace skill was edited or has an invalid install marker.');
  if (state === 'current') return 'current';

  const marker: InstallMarker = { schema: 1, sha256: digest(desiredSkill) };
  const markerContent = `${JSON.stringify(marker, null, 2)}\n`;
  const skillMode = beforeSkill ? (await lstat(skillPath)).mode & 0o777 : 0o600;
  const markerMode = beforeMarker ? (await lstat(markerPath)).mode & 0o777 : 0o600;
  if (state === 'unmanaged') {
    await atomicWrite(markerPath, markerContent, markerMode);
    return 'current';
  }
  const replaced = state === 'modified';
  if (beforeSkill) await backupSkill(directory, beforeSkill, skillMode);
  await atomicWrite(skillPath, desiredSkill, skillMode);
  try {
    await atomicWrite(markerPath, markerContent, markerMode);
  } catch (error) {
    if (beforeSkill) await atomicWrite(skillPath, beforeSkill, skillMode).catch(() => {});
    else await unlink(skillPath).catch(() => {});
    throw error;
  }
  if (!beforeSkill) return 'installed';
  return replaced ? 'replaced' : 'updated';
}

/** Update an existing CoSpace-managed skill; never creates a new install. */
export async function syncManagedSkill(
  directory: string,
  desiredSkill: string,
  options: InstallSkillOptions = {},
): Promise<'updated' | 'replaced' | 'current' | 'skipped'> {
  const state = await inspectSkillInstall(directory, desiredSkill);
  if (state === 'current') return 'current';
  if (state === 'unmanaged') {
    await installSkill(directory, desiredSkill, options);
    return 'current';
  }
  if (state === 'outdated') {
    await installSkill(directory, desiredSkill, options);
    return 'updated';
  }
  if (state === 'modified' && options.replaceModified === true) {
    await installSkill(directory, desiredSkill, options);
    return 'replaced';
  }
  return 'skipped';
}

/** Remove only the unchanged skill and marker installed by CoSpace. */
export async function uninstallManagedSkill(directory: string): Promise<boolean> {
  if (!(await ensureSafePath(directory, false))) return false;
  const skillPath = path.join(directory, 'SKILL.md');
  const markerPath = path.join(directory, '.cospace-install.json');
  if (!(await ensureSafeFile(skillPath)) || !(await ensureSafeFile(markerPath))) return false;
  const [skill, markerBytes] = await Promise.all([
    readOptional(skillPath),
    readOptional(markerPath),
  ]);
  const marker = parseMarker(markerBytes);
  if (!skill || !marker || digest(skill) !== marker.sha256) return false;
  await unlink(skillPath);
  await unlink(markerPath);
  await rmdir(directory).catch(() => {});
  return true;
}

async function ensureSafePath(directory: string, create: boolean): Promise<boolean> {
  if (!path.isAbsolute(directory)) return false;
  const resolved = path.resolve(directory);
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) return false;
      if (current === resolved) {
        if (!info.isDirectory()) return false;
      }
    } catch (error) {
      if (isMissing(error)) {
        if (!create) return true;
        continue;
      }
      throw error;
    }
  }
  return true;
}

async function ensureSafeFile(file: string): Promise<boolean> {
  try {
    const info = await lstat(file);
    return info.isFile() && !info.isSymbolicLink();
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
}

/**
 * Copy the file about to be replaced beside the managed skill.
 *
 * The name is hidden and never matches a discovered skill, so the Agent ignores it;
 * the replaced text stays recoverable instead of disappearing.
 */
async function backupSkill(directory: string, content: Buffer, mode: number): Promise<void> {
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const suffix = randomBytes(3).toString('hex');
  const backup = path.join(directory, `.SKILL.md.cospace-bak.${stamp}.${suffix}`);
  await atomicWrite(backup, content, mode);
  const saved = await readFile(backup);
  if (!saved.equals(content)) {
    await unlink(backup).catch(() => {});
    throw new Error('Could not verify the skill backup; the existing skill was left unchanged.');
  }
}

async function readOptional(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function parseMarker(content: Buffer | null): InstallMarker | null {
  if (!content) return null;
  try {
    const value: unknown = JSON.parse(content.toString('utf8'));
    if (
      value !== null &&
      typeof value === 'object' &&
      'schema' in value &&
      value.schema === 1 &&
      'sha256' in value &&
      typeof value.sha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(value.sha256)
    )
      return { schema: 1, sha256: value.sha256 };
  } catch {}
  return null;
}

function digest(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

async function atomicWrite(file: string, content: string | Buffer, mode: number): Promise<void> {
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    await writeFile(temporary, content, { mode, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
  }
}

function isMissing(error: unknown): error is NodeJS.ErrnoException {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}
