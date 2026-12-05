// Run only on an explicitly supplied small, disposable filesystem.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, readFile, rm, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDiagnostics } from '../../packages/diagnostics/src/index.js';
import { createFileSink } from '../../packages/local-runtime/src/diagnostics.js';
import { SpaceService } from '../../packages/review-core/src/space-service.js';

const target = process.env.COSPACE_ENOSPC_TEST_ROOT;
if (!target || !path.isAbsolute(target)) throw new Error('Set COSPACE_ENOSPC_TEST_ROOT to an absolute path on a disposable small filesystem');
const filesystem = await statfs(target);
const available = Number(filesystem.bavail) * Number(filesystem.bsize);
if (available > 8 * 1024 * 1024) throw new Error('Refusing to fill a filesystem with more than 8 MiB available');
const runtime = await mkdtemp(path.join(target, 'runtime-'));
const dataHome = await mkdtemp(path.join(tmpdir(), 'cospace-enospc-data-'));
const filler = path.join(runtime, 'filler');
const sink = createFileSink(runtime);
const log = createDiagnostics({ sink: record => sink.write(record), host: 'local', component: 'daemon', runtimeId: randomUUID() });
let space;
try {
  await mkdir(path.join(runtime, 'logs'), { mode: 0o700 });
  // A whole block ensures the next append needs a new allocation.
  await writeFile(path.join(runtime, 'logs', 'daemon.jsonl'), `${' '.repeat(4095)}\n`, { mode: 0o600 });
  const handle = await open(filler, 'w', 0o600);
  let sawFull = false;
  try {
    const block = Buffer.alloc(4096);
    for (let n = 0; n < 2049; n++) {
      try { await handle.write(block); }
      catch (error) { if (error.code !== 'ENOSPC') throw error; sawFull = true; break; }
    }
  } finally { await handle.close(); }
  assert.equal(sawFull, true, 'test must reach real ENOSPC');
  log('service.start');
  await sink.drain();
  // Document data is deliberately on another filesystem: a logging failure
  // must not turn an otherwise viable transaction into a failure.
  space = new SpaceService(dataHome);
  space.createDocument({ id: 'fixture', content: '# fixture', operationId: 'fixture-op' });
  assert.equal(space.readDocument('fixture').content, '# fixture');
  await rm(filler);
  log('service.ready');
  await sink.close();
  const records = (await readFile(path.join(runtime, 'logs', 'daemon.jsonl'), 'utf8')).split('\n').filter(line => line.trim()).map(JSON.parse);
  assert.ok(records.some(record => record.event === 'diagnostics.dropped' && record.count === 1));
  assert.ok(records.some(record => record.event === 'service.ready'));
  console.log('Actual ENOSPC: business write succeeded; diagnostics recovered and reported one dropped event.');
} finally {
  space?.close();
  await sink.close();
  await rm(runtime, { recursive: true, force: true });
  await rm(dataHome, { recursive: true, force: true });
}
