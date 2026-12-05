import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const digest = value => createHash('sha256').update(value).digest('hex');
async function optionalRead(file) {
  try { return await readFile(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function regularOrMissing(file) {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) return false;
    return info;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function safePath(file) {
  try { return !(await lstat(file)).isSymbolicLink(); }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}
async function atomicWrite(file, data, mode = 0o600) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`);
  try { await writeFile(temporary, data, { mode, flag: 'wx' }); await rename(temporary, file); }
  finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

// Quietly updates only a Skill whose content still matches the installer marker.
// Missing, edited, malformed, or linked installations are left untouched.
export async function syncWorkBuddySkill(skill, home = process.env.HOME) {
  if (!home || typeof skill !== 'string' || !skill) return 'skipped';
  const root = path.join(home, '.workbuddy');
  const directory = path.join(root, 'skills', 'cospace-review');
  const skillPath = path.join(directory, 'SKILL.md');
  const markerPath = path.join(directory, '.cospace-install.json');
  for (const file of [root, path.join(root, 'skills'), directory, skillPath, markerPath]) {
    if (!(await safePath(file))) return 'skipped';
  }
  const [previous, markerBytes] = await Promise.all([optionalRead(skillPath), optionalRead(markerPath)]);
  if (!previous || !markerBytes) return 'skipped';
  let marker;
  try { marker = JSON.parse(markerBytes.toString()); } catch { return 'skipped'; }
  if (marker?.schema !== 1 || marker.sha256 !== digest(previous)) return 'skipped';
  if (previous.toString() === skill) return 'current';

  const markerContent = `${JSON.stringify({ schema: 1, sha256: digest(skill) }, null, 2)}\n`;
  const skillInfo = await regularOrMissing(skillPath);
  const markerInfo = await regularOrMissing(markerPath);
  if (!skillInfo || !markerInfo) return 'skipped';
  await atomicWrite(skillPath, skill, skillInfo.mode & 0o777);
  try { await atomicWrite(markerPath, markerContent, markerInfo.mode & 0o777); }
  catch (error) {
    await atomicWrite(skillPath, previous, skillInfo.mode & 0o777).catch(() => {});
    throw error;
  }
  return 'updated';
}
