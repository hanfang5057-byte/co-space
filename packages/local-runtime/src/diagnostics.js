import { mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { sanitizeEvent } from '../../diagnostics/src/index.js';

const MAX_FILE = 2 * 1024 * 1024;
const MAX_AGE = 7 * 86400000;
const MAX_QUEUE = 256;
const LOG_NAME = /^daemon(?:\.[1-4])?\.jsonl$/;

function sanitizeSummary(value = {}) {
  const result = {};
  for (const key of ['version', 'nodeVersion']) {
    if (typeof value[key] === 'string' && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(value[key]) && value[key].length <= 64) result[key] = value[key];
  }
  if (['darwin', 'linux', 'win32', 'freebsd', 'openbsd', 'aix', 'sunos'].includes(value.platform)) result.platform = value.platform;
  if (['x64', 'arm64', 'arm', 'ia32', 'ppc64', 's390x', 'riscv64'].includes(value.architecture)) result.architecture = value.architecture;
  if (['running', 'not_advertised', 'unknown'].includes(value.service)) result.service = value.service;
  if (['available', 'unavailable', 'pending', 'unknown'].includes(value.logStatus)) result.logStatus = value.logStatus;
  for (const key of ['protocolCompatible', 'dataLayoutVersionNotNewer', 'logFilePresent']) if (typeof value[key] === 'boolean' || value[key] === null) result[key] = value[key];
  if (Number.isSafeInteger(value.dataLayoutVersion) && value.dataLayoutVersion >= 0 && value.dataLayoutVersion <= 100000) result.dataLayoutVersion = value.dataLayoutVersion;
  else if (value.dataLayoutVersion === null) result.dataLayoutVersion = null;
  return result;
}

// Only the daemon owns these files. The bounded queue avoids blocking business I/O.
export function createFileSink(runtimeHome, { maxFile = MAX_FILE } = {}) {
  const dir = path.join(runtimeHome, 'logs');
  const active = path.join(dir, 'daemon.jsonl');
  let queue = [], running = false, dropped = 0, reported = false, closing = false, status = 'pending';
  let idle = [];
  async function flush() {
    if (running) return;
    running = true;
    let current = null;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        const directory = await open(dir, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0));
        try { await directory.chmod(0o700); } finally { await directory.close(); }
      }
      while (queue.length) {
        current = queue.shift();
        const { line } = current;
        const info = await stat(active).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
        if (info && Date.now() - info.birthtimeMs > MAX_AGE) {
          // Discard the entire expired segment instead of retaining older
          // records for another full rotation window.
          await rm(active, { force: true });
        } else if (info && info.size + Buffer.byteLength(line) > maxFile) {
          await rm(path.join(dir, 'daemon.4.jsonl'), { force: true });
          for (let i = 3; i >= 1; i--) await rename(path.join(dir, `daemon.${i}.jsonl`), path.join(dir, `daemon.${i + 1}.jsonl`)).catch(error => { if (error.code !== 'ENOENT') throw error; });
          await rename(active, path.join(dir, 'daemon.1.jsonl'));
        }
        for (let i = 1; i <= 4; i++) {
          const file = path.join(dir, `daemon.${i}.jsonl`);
          const item = await stat(file).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
          if (item && Date.now() - item.birthtimeMs > MAX_AGE) await rm(file, { force: true });
        }
        const handle = await open(active, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW || 0), 0o600);
        try { await handle.chmod(0o600); await handle.writeFile(line); } finally { await handle.close(); }
        current = null;
        status = 'available';
        reported = false;
      }
    } catch {
      // A failed dropped-count record represents already lost events; preserve
      // that count rather than counting the synthetic record as one event.
      for (const item of [...(current ? [current] : []), ...queue]) dropped += item.droppedCount || 1;
      queue = [];
      status = 'unavailable';
      if (!reported) { reported = true; process.stderr.write('CoSpace diagnostics unavailable.\n'); }
    } finally { running = false; for (const resolve of idle.splice(0)) resolve(); if (queue.length) void flush(); }
  }
  return {
    status() { return status; },
    write(record) {
      if (closing) return;
      const safe = sanitizeEvent(record); if (!safe) return;
      const line = `${JSON.stringify(safe)}\n`;
      if (Buffer.byteLength(line) > 4096 || queue.length >= MAX_QUEUE) { dropped++; return; }
      if (dropped && queue.length < MAX_QUEUE - 1) {
        const count = Math.min(dropped, 86400000); dropped -= count;
        const summary = sanitizeEvent({ schemaVersion: 1, timestamp: safe.timestamp, level: 'warn', event: 'diagnostics.dropped', component: safe.component, host: safe.host, runtimeId: safe.runtimeId, appVersion: safe.appVersion, count });
        queue.push({ line: `${JSON.stringify(summary)}\n`, droppedCount: count });
      }
      queue.push({ line }); void flush();
    },
    async drain() { if (running || queue.length) await new Promise(resolve => idle.push(resolve)); },
    async close() { closing = true; if (running || queue.length) await new Promise(resolve => idle.push(resolve)); },
  };
}

export async function exportDiagnostics({ runtimeHome, destination, summary }) {
  const dir = path.join(runtimeHome, 'logs');
  const records = []; let totalBytes = 0; let truncated = false; const missing = ['browser diagnostics not included', 'MCP stderr not included', 'DSH host logs not included'];
  const names = await readdir(dir).catch(() => { missing.push('daemon logs unavailable'); return []; });
  const logNames = names.filter(name => LOG_NAME.test(name)).sort();
  if (!logNames.length) missing.push('daemon logs unavailable');
  for (const name of logNames) {
    const file = path.join(dir, name);
    const info = await stat(file).catch(() => null);
    if (!info || info.size > MAX_FILE || Date.now() - info.mtimeMs > MAX_AGE) { truncated = true; continue; }
    // Read a bounded snapshot through one handle. A rotation or concurrent append
    // cannot turn a previously checked size into an unbounded allocation.
    let content = '';
    try {
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        const current = await handle.stat();
        if (!current.isFile() || current.size > MAX_FILE) { truncated = true; continue; }
        const buffer = Buffer.alloc(current.size);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== current.size) truncated = true;
        content = buffer.subarray(0, bytesRead).toString('utf8');
      } finally { await handle.close(); }
    } catch { missing.push('log unavailable during export'); }
    for (const line of content.split('\n')) {
      if (!line) continue;
      if (Buffer.byteLength(line) > 4096) { truncated = true; continue; }
      try {
        const record = sanitizeEvent(JSON.parse(line));
        if (!record) { truncated = true; continue; }
        const age = Date.now() - Date.parse(record.timestamp);
        if (age < 0 || age > MAX_AGE) { truncated = true; continue; }
        const size = Buffer.byteLength(JSON.stringify(record)) + 1;
        if (totalBytes + size > 9 * 1024 * 1024) { truncated = true; continue; }
        totalBytes += size; records.push(record);
      } catch { truncated = true; }
    }
  }
  records.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const payload = { manifest: { schemaVersion: 1, generatedAt: new Date().toISOString(), from: records[0]?.timestamp || null, to: records.at(-1)?.timestamp || null, sources: ['local daemon'], missing: [...new Set(missing)], truncated, maxAgeDays: 7 }, summary: sanitizeSummary(summary), records };
  const compressed = await promisify(gzip)(Buffer.from(JSON.stringify(payload)));
  await writeFile(destination, compressed, { flag: 'wx', mode: 0o600 });
  return { records: records.length, missing, truncated };
}
