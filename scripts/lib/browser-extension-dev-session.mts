import { createHash } from 'node:crypto';
import { access, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Environment variable that points a development Host/MCP at its session lease. */
export const DEV_SESSION_ENV = 'COSPACE_DEV_SESSION';

/** Heartbeat file shared by the watcher and every launcher it prepares for this checkout. */
export function extensionDevSessionPath(root: string): string {
  const id = createHash('sha256').update(root).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `cospace-browser-extension-dev-${id}.session.json`);
}

/** Active development HOME shared with explicit WorkBuddy configuration. */
export function extensionDevActiveHomePath(root: string): string {
  return `${extensionDevSessionPath(root)}.home`;
}

export interface ExtensionDevSession {
  path: string;
  ownerPid: number;
}

async function writeHeartbeat(sessionPath: string, ownerPid: number): Promise<void> {
  const body = JSON.stringify({ schema: 1, ownerPid, heartbeatAt: Date.now() });
  const temp = `${sessionPath}.${process.pid}.tmp`;
  await writeFile(temp, body, { mode: 0o600 });
  await rename(temp, sessionPath);
}

/** Publish a fresh lease owned by this watcher process. */
export async function startExtensionDevSession(
  root: string,
  ownerPid = process.pid,
): Promise<ExtensionDevSession> {
  const sessionPath = extensionDevSessionPath(root);
  await writeHeartbeat(sessionPath, ownerPid);
  return { path: sessionPath, ownerPid };
}

/** Keep the lease alive while the watcher is running. */
export async function refreshExtensionDevSession(session: ExtensionDevSession): Promise<void> {
  await writeHeartbeat(session.path, session.ownerPid);
}

/** Invalidate every debug Host/MCP launched from this checkout. */
export async function stopExtensionDevSession(session: ExtensionDevSession): Promise<void> {
  await rm(session.path, { force: true });
}

/** Publish the active development HOME so `--workbuddy` can reuse the same socket. */
export async function writeActiveExtensionDevHome(root: string, home: string): Promise<void> {
  const target = extensionDevActiveHomePath(root);
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, `${home}\n`, { mode: 0o600 });
  await rename(temp, target);
}

export async function clearActiveExtensionDevHome(root: string): Promise<void> {
  await rm(extensionDevActiveHomePath(root), { force: true });
}

export async function readActiveExtensionDevHome(root: string): Promise<string | undefined> {
  try {
    const session = await stat(extensionDevSessionPath(root));
    if (Date.now() - session.mtimeMs > 10_000) return undefined;
    const home = (await readFile(extensionDevActiveHomePath(root), 'utf8')).trim();
    if (!path.isAbsolute(home)) return undefined;
    await access(path.join(home, 'companion'));
    return home;
  } catch {
    return undefined;
  }
}
