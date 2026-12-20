import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  constants,
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Environment variable that points a development Host/MCP at its session lease. */
export const DEV_SESSION_ENV = 'COSPACE_DEV_SESSION';

/** Short, stable temporary root so Unix socket paths stay under the OS limit. */
function extensionDevTempDirectory(): string {
  return process.platform === 'win32' ? os.tmpdir() : '/tmp';
}

function checkoutId(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 16);
}

export function extensionDevLockPath(root: string): string {
  return path.join(
    extensionDevTempDirectory(),
    `cospace-browser-extension-dev-${checkoutId(root)}.lock`,
  );
}

/** Heartbeat file shared by the watcher and every launcher it prepares for this checkout. */
export function extensionDevSessionPath(root: string): string {
  const id = checkoutId(root);
  return path.join(extensionDevTempDirectory(), `cospace-browser-extension-dev-${id}.session.json`);
}

/** Stable private HOME reused across watcher restarts for one checkout. */
export function extensionDevHomePath(root: string): string {
  const id = checkoutId(root);
  return path.join(extensionDevTempDirectory(), `cospace-dev-${id}`);
}

/** Create or validate the private development HOME before launching from it. */
export async function ensureExtensionDevHome(root: string): Promise<string> {
  const home = extensionDevHomePath(root);
  try {
    await mkdir(home, { mode: 0o700 });
  } catch (error: unknown) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
    const info = await lstat(home);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error(`Development HOME is not a private directory: ${home}`);
    if (typeof process.getuid === 'function' && info.uid !== process.getuid())
      throw new Error(`Development HOME belongs to another user: ${home}`);
  }
  await chmod(home, 0o700);
  return home;
}

/** Active development HOME shared with explicit WorkBuddy configuration. */
export function extensionDevActiveHomePath(root: string): string {
  return `${extensionDevSessionPath(root)}.home`;
}

export interface ExtensionDevSession {
  root: string;
  ownerPid: number;
  sessionId: string;
}

async function writeHeartbeat(
  sessionPath: string,
  ownerPid: number,
  sessionId: string,
): Promise<void> {
  const body = JSON.stringify({ schema: 1, ownerPid, sessionId, heartbeatAt: Date.now() });
  const temp = `${sessionPath}.${process.pid}.tmp`;
  await writeFile(temp, body, { mode: 0o600 });
  await rename(temp, sessionPath);
}

/** Publish a fresh lease owned by this watcher process. */
export async function startExtensionDevSession(
  root: string,
  ownerPid = process.pid,
  sessionId = randomUUID(),
): Promise<ExtensionDevSession> {
  await clearActiveExtensionDevHome(root);
  const sessionPath = extensionDevSessionPath(root);
  await writeHeartbeat(sessionPath, ownerPid, sessionId);
  return { root, ownerPid, sessionId };
}

/** Keep the lease alive while the watcher is running. */
export async function refreshExtensionDevSession(session: ExtensionDevSession): Promise<void> {
  await writeHeartbeat(extensionDevSessionPath(session.root), session.ownerPid, session.sessionId);
}

/** Invalidate every debug Host/MCP launched from this checkout. */
export async function stopExtensionDevSession(session: ExtensionDevSession): Promise<void> {
  await rm(extensionDevSessionPath(session.root), { force: true });
  await clearActiveExtensionDevHome(session.root);
}

/** Publish the active development HOME bound to the current watcher session. */
export async function writeActiveExtensionDevHome(
  session: ExtensionDevSession,
  home: string,
): Promise<void> {
  if (home !== extensionDevHomePath(session.root)) throw new Error('Unexpected development HOME.');
  const target = extensionDevActiveHomePath(session.root);
  const temp = `${target}.${process.pid}.tmp`;
  const body = JSON.stringify({
    schema: 1,
    sessionId: session.sessionId,
    ownerPid: session.ownerPid,
    home,
  });
  await writeFile(temp, `${body}\n`, { mode: 0o600 });
  await rename(temp, target);
}

async function clearActiveExtensionDevHome(root: string): Promise<void> {
  await rm(extensionDevActiveHomePath(root), { force: true });
}

export async function readActiveExtensionDevHome(root: string): Promise<string | undefined> {
  try {
    const session: unknown = JSON.parse(await readFile(extensionDevSessionPath(root), 'utf8'));
    if (!isRecord(session)) return undefined;
    const { ownerPid, sessionId, heartbeatAt } = session;
    if (
      session.schema !== 1 ||
      typeof ownerPid !== 'number' ||
      !Number.isInteger(ownerPid) ||
      ownerPid <= 0 ||
      typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      typeof heartbeatAt !== 'number' ||
      !Number.isFinite(heartbeatAt) ||
      Math.abs(Date.now() - heartbeatAt) > 10_000 ||
      !ownerAlive(ownerPid)
    )
      return undefined;
    const home = extensionDevHomePath(root);
    const ready: unknown = JSON.parse(await readFile(extensionDevActiveHomePath(root), 'utf8'));
    if (
      !isRecord(ready) ||
      ready.schema !== 1 ||
      ready.sessionId !== sessionId ||
      ready.ownerPid !== ownerPid ||
      ready.home !== home
    )
      return undefined;
    await access(path.join(home, 'companion'), constants.X_OK);
    return home;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}
