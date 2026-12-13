/**
 * Storage micro-benchmark for the SQLite profile.
 *
 * Measures the cost of reading and rewriting one document while the rest of the
 * space grows. Numbers are only comparable on one machine: the point is the
 * shape (does one edit scale with the whole space?), not an absolute promise.
 *
 * SQLite runs synchronously inside the host process, so `write ms` is also how
 * long the event loop stays blocked for that call.
 *
 * Usage:
 *   node scripts/bench-storage.mts
 *   node scripts/bench-storage.mts --documents 10,100,500 --size 16384 --rounds 21 --json
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ReviewKernel } from '../packages/review-core/index.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value === undefined || value === '' ? fallback : value;
}

const requested = option('documents', '10,100,500')
  .split(',')
  .map((value) => Number(value))
  .filter((value) => Number.isSafeInteger(value) && value > 0);
if (requested.length === 0) throw new Error('--documents needs at least one positive integer');
const size = Number(option('size', '16384'));
const rounds = Number(option('rounds', '21'));
const asJson = process.argv.includes('--json');

interface Row {
  documents: number;
  payloadBytes: number;
  readMs: number;
  writeMs: number;
}

function median(values: number[]): number {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted[middle] ?? 0;
}

async function measure(run: () => Promise<unknown>): Promise<number> {
  for (let index = 0; index < 2; index += 1) await run();
  const samples: number[] = [];
  for (let index = 0; index < rounds; index += 1) {
    const started = performance.now();
    await run();
    samples.push(performance.now() - started);
  }
  return median(samples);
}

async function seed(kernel: ReviewKernel, count: number, contentSize: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const tree = await kernel.readTree();
    await kernel.createDocument({
      content: `seed-${index}-${'x'.repeat(contentSize)}`,
      baseTreeRevision: tree.treeRevision,
      operationId: `seed-${index}`,
    });
  }
}

const rows: Row[] = [];
const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-bench-'));
try {
  for (const count of requested) {
    const databasePath = path.join(directory, `bench-${count}.sqlite`);
    const storage = new SqliteReviewStorage(databasePath);
    const kernel = new ReviewKernel(storage);
    try {
      await seed(kernel, count, size);
      const first = (await kernel.listDocuments())[0];
      if (!first) throw new Error('benchmark seed produced no document');
      const readMs = await measure(async () => kernel.readDocument(first.id));
      let writeIndex = 0;
      const writeMs = await measure(async () => {
        writeIndex += 1;
        const document = await kernel.readDocument(first.id);
        if (!document) throw new Error('benchmark document vanished');
        await kernel.updateContent({
          docId: first.id,
          baseVersion: document.version,
          content: `write-${writeIndex}-${'x'.repeat(size)}`,
          operationId: `write-${writeIndex}`,
        });
      });
      const db = new DatabaseSync(databasePath);
      try {
        const row = db
          .prepare(
            'SELECT sum(length(CAST(payload AS BLOB))) AS bytes FROM review_kernel_documents',
          )
          .get() as { bytes: number } | undefined;
        rows.push({
          documents: count,
          payloadBytes: row?.bytes ?? 0,
          readMs,
          writeMs,
        });
      } finally {
        db.close();
      }
    } finally {
      storage.close();
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}

if (asJson) console.log(JSON.stringify({ size, rounds, rows }, null, 2));
else {
  console.log(`document size ${size} B, ${rounds} rounds, median`);
  console.table(
    rows.map((row) => ({
      documents: row.documents,
      'payload KiB': Math.round(row.payloadBytes / 1024),
      'read ms': Number(row.readMs.toFixed(2)),
      'write ms': Number(row.writeMs.toFixed(2)),
    })),
  );
}
