import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { REVIEW_API_METHODS } from '../packages/adapter-contract/src/index.ts';
import {
  assertReviewApiArchitecture,
  type ReviewApiSource,
} from '../scripts/lib/review-api-architecture.mts';

const root = path.resolve(import.meta.dirname, '..');

async function sources(directory: string): Promise<ReviewApiSource[]> {
  const found: ReviewApiSource[] = [];
  async function visit(relative: string): Promise<void> {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.'))
        continue;
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (/\.[cm]?[jt]sx?$/u.test(entry.name))
        found.push({ file: child, source: await readFile(path.join(root, child), 'utf8') });
    }
  }
  await visit(directory);
  return found;
}

async function workspaceSources(): Promise<ReviewApiSource[]> {
  return (
    await Promise.all(
      [
        'packages/adapter-contract/src',
        'packages/host-api/src',
        'packages/review-ui/src',
        'packages/transport-http',
        'apps/browser-extension',
        'adapters/dsh',
      ].map(sources),
    )
  ).flat();
}

function changed(
  files: readonly ReviewApiSource[],
  file: string,
  change: (source: string) => string,
): ReviewApiSource[] {
  return files.map((entry) =>
    entry.file === file ? { ...entry, source: change(entry.source) } : entry,
  );
}

test('the real workspace satisfies the Review API execution architecture', async () => {
  const files = await workspaceSources();
  assert.doesNotThrow(() => assertReviewApiArchitecture(files, REVIEW_API_METHODS));
});

test('an alternate Review API schema or method list outside the registry is rejected', async () => {
  const testSources = await workspaceSources();
  const alternateSchema = [
    ...testSources,
    {
      file: 'packages/adapter-contract/src/review-api-alternate.ts',
      source:
        "import { z } from 'zod'; export const reviewApiSchema = { readDocument: z.object({}) };\n",
    },
  ];
  assert.throws(
    () => assertReviewApiArchitecture(alternateSchema, REVIEW_API_METHODS),
    /schema registry|another Review schema/u,
  );
  const duplicateMethods = [
    ...testSources,
    {
      file: 'packages/adapter-contract/src/review-api-methods.ts',
      source:
        "export const REVIEW_API_METHODS = ['listSpaces', 'listDocuments', 'readDocument'] as const;\n",
    },
  ];
  assert.throws(
    () => assertReviewApiArchitecture(duplicateMethods, REVIEW_API_METHODS),
    /repeats Review API method names/u,
  );
});

test('a direct kernel call in the host API or extension bypass is rejected', async () => {
  const testSources = await workspaceSources();
  const hostBypass = [
    ...testSources,
    {
      file: 'packages/host-api/src/review-api-bypass.ts',
      source:
        'export const bypass = (kernel: { createFolder(value: unknown): unknown }, value: unknown) => kernel.createFolder(value);\n',
    },
  ];
  assert.throws(
    () => assertReviewApiArchitecture(hostBypass, REVIEW_API_METHODS),
    /bypasses the authoritative Review API dispatcher/u,
  );
  const localHostSchema = [
    ...testSources,
    {
      file: 'packages/host-api/src/review-api-schema.ts',
      source: "import { z } from 'zod'; export const schema = z.object({});\n",
    },
  ];
  assert.throws(
    () => assertReviewApiArchitecture(localHostSchema, REVIEW_API_METHODS),
    /alternate Review API schema outside adapter-contract/u,
  );
  const extensionBypass = changed(
    testSources,
    'apps/browser-extension/background.ts',
    (source) => `${source}\nvoid reviewKernel.deleteDocument({} as never);\n`,
  );
  assert.throws(
    () => assertReviewApiArchitecture(extensionBypass, REVIEW_API_METHODS),
    /browser extension Review API routes/u,
  );
});

test('weakening handler typing or keeping a second Change Event parser is rejected', async () => {
  const testSources = await workspaceSources();
  const looseHandlers = changed(testSources, 'packages/host-api/src/review-api.ts', (source) =>
    source.replace('const reviewApiHandlers: ReviewApiHandlers =', 'const reviewApiHandlers ='),
  );
  assert.throws(
    () => assertReviewApiArchitecture(looseHandlers, REVIEW_API_METHODS),
    /complete mapped handler type/u,
  );
  const duplicateEvents = changed(
    testSources,
    'packages/transport-http/client.ts',
    (source) => `${source}\nfunction parseChangeEvent(value: unknown) { return value; }\n`,
  );
  assert.throws(
    () => assertReviewApiArchitecture(duplicateEvents, REVIEW_API_METHODS),
    /second Change Event validator/u,
  );
  const castBypass = changed(
    testSources,
    'packages/host-api/src/index.ts',
    (source) => `${source}\nvoid (dispatchRaw as unknown as () => void);\n`,
  );
  assert.throws(
    () => assertReviewApiArchitecture(castBypass, REVIEW_API_METHODS),
    /unsafe assertion/u,
  );
});

test('local Zod schemas outside the public Review contract remain allowed', async () => {
  const testSources = await workspaceSources();
  const localSchema: ReviewApiSource = {
    file: 'packages/transport-http/local-form-schema.ts',
    source: "import { z } from 'zod'; export const localForm = z.object({ title: z.string() });\n",
  };
  assert.doesNotThrow(() =>
    assertReviewApiArchitecture([...testSources, localSchema], REVIEW_API_METHODS),
  );
});
