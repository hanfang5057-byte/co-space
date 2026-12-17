import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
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

test('the real workspace allows declared private bridges but no public Review API bypass', async () => {
  const files = await workspaceSources();
  const byFile = new Map(files.map(({ file, source }) => [file, source]));
  assert.match(byFile.get('packages/host-api/src/index.ts') ?? '', /review\.findSend\(/u);
  assert.match(byFile.get('adapters/dsh/index.ts') ?? '', /runtime\.ensure\(\)/u);
  assert.match(byFile.get('adapters/dsh/index.ts') ?? '', /kernel\.decideBatch/u);
  assert.match(
    byFile.get('adapters/dsh/server/local-space.ts') ?? '',
    /kernel\.recoverInterruptedSends/u,
  );
  assert.match(
    byFile.get('adapters/dsh/server/local-space.ts') ?? '',
    /createKernelReviewToolService\(kernel\)/u,
  );
  assert.doesNotMatch(
    byFile.get('adapters/dsh/server/local-space.ts') ?? '',
    /Reflect\.(?:get|apply)\(/u,
  );
  assert.doesNotThrow(() => assertReviewApiArchitecture(files, root));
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
    () => assertReviewApiArchitecture(alternateSchema, root),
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
    () => assertReviewApiArchitecture(duplicateMethods, root),
    /repeats Review API method names/u,
  );
});

test('kernel aliases and differently named kernel operations are rejected', async () => {
  const testSources = await workspaceSources();
  const hostBypass = [
    ...testSources,
    {
      file: 'packages/host-api/src/review-api-bypass.ts',
      source: [
        "import type { ReviewKernel } from '@cospace/review-core';",
        'export async function bypass(kernel: ReviewKernel) {',
        '  const alias = kernel;',
        "  await alias.readReviewDocument('doc-1');",
        '  await kernel.updateContent({',
        "    docId: 'doc-1',",
        '    baseVersion: 0,',
        "    content: 'body',",
        "    operationId: 'op-1',",
        '  });',
        '  return kernel.readTree();',
        '}',
        '',
      ].join('\n'),
    },
  ];
  assert.throws(
    () => assertReviewApiArchitecture(hostBypass, root),
    /ReviewKernel\.readReviewDocument bypasses[\s\S]*ReviewKernel\.updateContent bypasses[\s\S]*ReviewKernel\.readTree bypasses/u,
  );
});

test('computed property access and destructuring cannot bypass the kernel boundary', async () => {
  const testSources = await workspaceSources();
  const computedBypass = [
    ...testSources,
    {
      file: 'packages/host-api/src/review-api-computed-bypass.ts',
      source: [
        "import type { ReviewKernel } from '@cospace/review-core';",
        'export async function bypass(kernel: ReviewKernel) {',
        "  const member = 'readTree' as const;",
        '  await kernel[member]();',
        '  const { updateContent } = kernel;',
        '  return updateContent;',
        '}',
        '',
      ].join('\n'),
    },
  ];
  assert.throws(
    () => assertReviewApiArchitecture(computedBypass, root),
    /ReviewKernel\.readTree bypasses[\s\S]*ReviewKernel\.updateContent bypasses/u,
  );

  const dynamicComputedBypass = [
    ...testSources,
    {
      file: 'packages/host-api/src/review-api-dynamic-bypass.ts',
      source: [
        "import type { ReviewKernel } from '@cospace/review-core';",
        'export async function bypass(kernel: ReviewKernel, member: string) {',
        '  return kernel[member]();',
        '}',
        '',
      ].join('\n'),
    },
  ];
  assert.throws(
    () => assertReviewApiArchitecture(dynamicComputedBypass, root),
    /dynamic computed ReviewKernel access/u,
  );
});

test('public execution outside the authoritative dispatcher is rejected', async () => {
  const testSources = await workspaceSources();
  const handlerMapBypass = changed(
    testSources,
    'packages/host-api/src/review-api.ts',
    (source) =>
      `${source}\nexport async function bypassReviewApi(kernel: ReviewKernel) { return kernel.readTree(); }\n`,
  );
  assert.throws(
    () => assertReviewApiArchitecture(handlerMapBypass, root),
    /called outside reviewApiHandlers; route public Review API execution through dispatchReviewApi/u,
  );
  const extensionBypass = [
    ...testSources,
    {
      file: 'apps/browser-extension/review-api-bypass.ts',
      source: [
        "import type { ReviewKernel } from '../../packages/review-core/index.ts';",
        'export async function bypass(kernel: ReviewKernel) {',
        "  return kernel.readReviewDocument('doc-1');",
        '}',
        '',
      ].join('\n'),
    },
  ];
  assert.throws(
    () => assertReviewApiArchitecture(extensionBypass, root),
    /ReviewKernel\.readReviewDocument bypasses the authoritative Review API dispatcher/u,
  );
});

test('a host-side alternate schema is rejected', async () => {
  const testSources = await workspaceSources();
  const localHostSchema = [
    ...testSources,
    {
      file: 'packages/host-api/src/review-api-schema.ts',
      source: "import { z } from 'zod'; export const schema = z.object({});\n",
    },
  ];
  assert.throws(
    () => assertReviewApiArchitecture(localHostSchema, root),
    /alternate Review API schema outside adapter-contract/u,
  );
});

test('weakening handler typing or keeping a second Change Event parser is rejected', async () => {
  const testSources = await workspaceSources();
  const looseHandlers = changed(testSources, 'packages/host-api/src/review-api.ts', (source) =>
    source.replace('const reviewApiHandlers: ReviewApiHandlers =', 'const reviewApiHandlers ='),
  );
  assert.throws(
    () => assertReviewApiArchitecture(looseHandlers, root),
    /complete mapped handler type/u,
  );
  const duplicateEvents = changed(
    testSources,
    'packages/transport-http/client.ts',
    (source) => `${source}\nfunction parseChangeEvent(value: unknown) { return value; }\n`,
  );
  assert.throws(
    () => assertReviewApiArchitecture(duplicateEvents, root),
    /second Change Event validator/u,
  );
  const castBypass = changed(
    testSources,
    'packages/host-api/src/index.ts',
    (source) => `${source}\nvoid (dispatchRaw as unknown as () => void);\n`,
  );
  assert.throws(() => assertReviewApiArchitecture(castBypass, root), /unsafe assertion/u);
});

test('local Zod schemas outside the public Review contract remain allowed', async () => {
  const testSources = await workspaceSources();
  const localSchema: ReviewApiSource = {
    file: 'packages/transport-http/local-form-schema.ts',
    source: "import { z } from 'zod'; export const localForm = z.object({ title: z.string() });\n",
  };
  assert.doesNotThrow(() => assertReviewApiArchitecture([...testSources, localSchema], root));
});
