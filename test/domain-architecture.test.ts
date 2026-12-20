import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  assertDomainStorageArchitecture,
  DOMAIN_STORAGE_BOUNDARY_FILES,
} from '../scripts/lib/domain-architecture.mts';
import type { TypeScriptSource } from '../scripts/lib/typescript-source-program.mts';

const root = path.resolve(import.meta.dirname, '..');

let cachedSources: Promise<TypeScriptSource[]> | undefined;
async function boundarySources(): Promise<TypeScriptSource[]> {
  cachedSources ??= Promise.all(
    DOMAIN_STORAGE_BOUNDARY_FILES.map(async (file) => ({
      file,
      source: await readFile(path.join(root, file), 'utf8'),
    })),
  );
  return cachedSources;
}

function changed(
  files: readonly TypeScriptSource[],
  file: string,
  update: (source: string) => string,
): TypeScriptSource[] {
  return files.map((item) =>
    item.file === file ? { ...item, source: update(item.source) } : item,
  );
}

test('an unsafe assertion into a domain type is rejected regardless of helper names', async () => {
  const files = await boundarySources();
  const mutated = changed(files, 'packages/storage-indexeddb/records.ts', (source) => {
    const typeImport =
      "import type { FolderNode, ReviewDocument, ReviewTreeNode } from '@cospace/review-core';";
    assert.ok(source.includes(typeImport));
    return `${source}\nexport function remembered(value: unknown): ReviewDocument {\n  return value as ReviewDocument;\n}\n`;
  });
  assert.throws(
    () => assertDomainStorageArchitecture(mutated, root),
    /asserts into a Review Kernel domain type instead of decoding it/u,
  );
});

test('a local domain type predicate is rejected even when it has a different name', async () => {
  const files = await boundarySources();
  const mutated = changed(
    files,
    'packages/storage-indexeddb/records.ts',
    (source) =>
      `${source}\nexport function looksReadable(value: unknown): value is ReviewDocument {\n  return value !== null;\n}\n`,
  );
  assert.throws(
    () => assertDomainStorageArchitecture(mutated, root),
    /declares a local type predicate/u,
  );
});

test('removing the shared decoder call is rejected even without a type assertion', async () => {
  const files = await boundarySources();
  const mutated = changed(
    files,
    'packages/storage-indexeddb/records.ts',
    (source) =>
      `${source.replaceAll('decodeReviewDocument(', 'unvalidatedDocument(')}
function unvalidatedDocument(value: unknown): ReviewDocument {
  return JSON.parse(JSON.stringify(value));
}\n`,
  );
  assert.throws(
    () => assertDomainStorageArchitecture(mutated, root),
    /must call the shared decodeReviewDocument/u,
  );
});

test('removing the strict write validator from a transaction boundary is rejected', async () => {
  const files = await boundarySources();
  const mutated = changed(files, 'packages/storage-sqlite/src/review-storage.ts', (source) => {
    assert.ok(source.includes('assertWritableReviewDocument(document);'));
    return source.replace('assertWritableReviewDocument(document);', 'void document;');
  });
  assert.throws(
    () => assertDomainStorageArchitecture(mutated, root),
    /must call the shared assertWritableReviewDocument/u,
  );
});

test('a new unregistered storage module cannot silently join the persistence boundary', async () => {
  const files = await boundarySources();
  assert.throws(
    () =>
      assertDomainStorageArchitecture(
        [
          ...files,
          {
            file: 'packages/storage-indexeddb/unregistered.ts',
            source: 'export const bypass = true;\n',
          },
        ],
        root,
      ),
    /new storage module; register it for domain architecture review/u,
  );
});

test('storage-format records remain writable without bypassing domain validation', async () => {
  const files = await boundarySources();
  const mutated = changed(
    files,
    'packages/storage-indexeddb/records.ts',
    (source) =>
      `${source}\nexport function storedEnvelope(value: unknown): Record<string, unknown> {\n  return value as Record<string, unknown>;\n}\n`,
  );
  assert.doesNotThrow(() => assertDomainStorageArchitecture(mutated, root));
});

test('the architecture check runs over the actual source files', async () => {
  const files = await boundarySources();
  assert.doesNotThrow(() => assertDomainStorageArchitecture(files, root));
});
