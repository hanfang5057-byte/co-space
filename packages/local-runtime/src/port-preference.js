import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const portFile = runtimeHome => path.join(runtimeHome, 'preferred-port.json');
const validPort = port => Number.isInteger(port) && port > 0 && port <= 65535;

export async function readPreferredPort(runtimeHome) {
  try {
    const stored = JSON.parse(await readFile(portFile(runtimeHome), 'utf8'));
    return validPort(stored.port) ? stored.port : null;
  } catch { return null; }
}

export async function rememberPreferredPort(runtimeHome, port) {
  if (!validPort(port)) return false;
  const file = portFile(runtimeHome);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ port })}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
    return true;
  } finally { await rm(temporary, { force: true }).catch(() => {}); }
}
