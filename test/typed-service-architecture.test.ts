import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { testArchitectureProbes } from './support/architecture.ts';
import {
  assertTypedServiceArchitecture,
  type TypedServiceSource,
} from '../scripts/lib/typed-service-architecture.mts';

const root = path.resolve(import.meta.dirname, '..');

async function sources(directory: string): Promise<TypedServiceSource[]> {
  const found: TypedServiceSource[] = [];
  async function visit(relative: string): Promise<void> {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      if (['node_modules', 'dist', 'target'].includes(entry.name) || entry.name.startsWith('.'))
        continue;
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (/\.(?:[cm]?ts)$/u.test(entry.name))
        found.push({ file: child, source: await readFile(path.join(root, child), 'utf8') });
    }
  }
  await visit(directory);
  return found;
}

let cachedSources: Promise<TypedServiceSource[]> | undefined;
async function workspaceSources(): Promise<TypedServiceSource[]> {
  cachedSources ??= Promise.all(
    ['packages/transport-mcp', 'packages/host-api', 'adapters/dsh', 'apps/browser-extension'].map(
      sources,
    ),
  ).then((groups) => groups.flat());
  return cachedSources;
}

const extra = (file: string, source: string): TypedServiceSource => ({ file, source });

function changed(
  files: readonly TypedServiceSource[],
  file: string,
  change: (source: string) => string,
): TypedServiceSource[] {
  return files.map((entry) =>
    entry.file === file ? { ...entry, source: change(entry.source) } : entry,
  );
}

test('the real service paths allow the explicit private bridge and optional host capabilities', async () => {
  const files = await workspaceSources();
  assert.match(
    files.find(({ file }) => file === 'packages/transport-mcp/kernel-bridge.ts')?.source ?? '',
    /switch \(method\)/u,
  );
  assert.match(
    files.find(({ file }) => file === 'adapters/dsh/server/send-target.ts')?.source ?? '',
    /sessionController\?: SessionController/u,
  );
  assert.doesNotThrow(() => assertTypedServiceArchitecture(files, root));
});

test('createToolSpecs rejects a weak service parameter', async () => {
  const files = await workspaceSources();
  const weakSignature = changed(
    files,
    'packages/transport-mcp/handlers.ts',
    (source) =>
      source.replace('service: ReviewToolService,', 'service: Backend,') +
      '\ninterface Backend { [name: string]: unknown }\n',
  );
  assert.throws(
    () => assertTypedServiceArchitecture(weakSignature, root),
    /createToolSpecs must accept the authoritative ReviewToolService port/u,
  );
});

test('explicit protocol switches and host-specific optional capabilities remain valid', async () => {
  const files = await workspaceSources();
  assert.doesNotThrow(() =>
    assertTypedServiceArchitecture(
      [
        ...files,
        extra(
          'packages/transport-mcp/explicit-protocol.ts',
          [
            'interface Handlers { read(): string; write(value: string): string }',
            'export function dispatch(method: string, handlers: Handlers, value: string): string {',
            '  switch (method) {',
            "    case 'read': return handlers.read();",
            "    case 'write': return handlers.write(value);",
            "    default: throw new Error('unsupported');",
            '  }',
            '}',
            '',
          ].join('\n'),
        ),
        extra(
          'adapters/dsh/server/host-capability.ts',
          [
            'interface HostCapabilities { linkFor?: (docId: string) => string }',
            "export const link = (host: HostCapabilities) => host.linkFor?.('doc-1');",
            '',
          ].join('\n'),
        ),
        extra(
          'packages/transport-mcp/renamed-port.ts',
          [
            "import type { ReviewToolService } from '@cospace/transport-mcp/service';",
            'type Alias = ReviewToolService;',
            'export async function readWithRenamedPort(backend: Alias) {',
            '  const alias = backend;',
            "  return alias.readDocument('doc-1');",
            '}',
            '',
          ].join('\n'),
        ),
      ],
      root,
    ),
  );
});

testArchitectureProbes(workspaceSources, (files) => assertTypedServiceArchitecture(files, root), {
  'broad service contracts are rejected by their type, without relying on names': [
    {
      file: 'packages/transport-mcp/backend.ts',
      source: [
        'export interface Backend { [name: string]: unknown }',
        'export type DispatchMap = object;',
        'export type CapabilityBag = Record<string, unknown>;',
        '',
      ].join('\n'),
      reason:
        /exported service-layer contract must not be a broad object or unconstrained index signature/u,
    },
  ],
  'reflection is rejected regardless of the weak parameter name': [
    {
      file: 'packages/transport-mcp/reflecting-backend.ts',
      source: [
        'export function invokeBackend(',
        '  backend: object,',
        '  operation: string,',
        '  args: unknown[],',
        '): unknown {',
        '  const member = Reflect.get(backend, operation);',
        '  return Reflect.apply(member, backend, args);',
        '}',
        '',
      ].join('\n'),
      reason: /Reflect\.get\/Reflect\.apply/u,
    },
  ],
  'service-port aliases, type aliases, and legal key types cannot use computed dispatch': [
    {
      file: 'packages/transport-mcp/aliased-variable.ts',
      source: [
        "import type { ReviewToolService } from '@cospace/transport-mcp/service';",
        'export function call(service: ReviewToolService, key: keyof ReviewToolService) {',
        '  const alias = service;',
        '  return alias[key];',
        '}',
        '',
      ].join('\n'),
      reason: /computed access cannot dispatch ReviewToolService capabilities/u,
    },
    {
      file: 'packages/transport-mcp/type-alias-with-a-string-literal-key.ts',
      source: [
        "import type { ReviewToolService } from '@cospace/transport-mcp/service';",
        'type PortAlias = ReviewToolService;',
        'export function call(port: PortAlias) {',
        "  return port['readDocument']('doc-1');",
        '}',
        '',
      ].join('\n'),
      reason: /computed access cannot dispatch ReviewToolService capabilities/u,
    },
    {
      file: 'packages/transport-mcp/typed-handler-map-keyed-by-the-port-contract.ts',
      source: [
        "import type { ReviewToolService } from '@cospace/transport-mcp/service';",
        'type Method = keyof ReviewToolService;',
        'export function call(',
        '  handlers: Record<Method, (docId: string) => Promise<unknown>>,',
        '  method: Method,',
        ') {',
        "  return handlers[method]('doc-1');",
        '}',
        '',
      ].join('\n'),
      reason: /computed access cannot dispatch ReviewToolService capabilities/u,
    },
  ],
  'runtime Proxies and dynamically invoked weak service maps are rejected': [
    {
      file: 'packages/transport-mcp/proxy-service.ts',
      source: 'export const service = new Proxy({}, { get: () => undefined });\n',
      reason: /runtime Proxy dispatch/u,
    },
    {
      file: 'packages/transport-mcp/bare-dispatch.ts',
      source: [
        'export function dispatch(',
        '  backend: Record<string, (...args: unknown[]) => unknown>,',
        '  operation: string,',
        ') {',
        '  return backend[operation]();',
        '}',
        '',
      ].join('\n'),
      reason: /dynamic service dispatch/u,
    },
  ],
  'unsafe assertions and raw kernel wiring cannot escape the service port': [
    {
      file: 'packages/transport-mcp/escaped-service.ts',
      source: [
        "import type { ReviewToolService } from '@cospace/transport-mcp/service';",
        'export function erase(service: ReviewToolService) {',
        '  return service as Record<string, unknown>;',
        '}',
        'declare const raw: unknown;',
        'export const service = raw as unknown as ReviewToolService;',
        'export const nothing = raw as never;',
        '',
      ].join('\n'),
      reason: /unsafe type assertion/u,
    },
    {
      file: 'adapters/dsh/server/raw-kernel-wiring.ts',
      source: [
        'import { createToolSpecs } from "@cospace/transport-mcp/handlers";',
        'export function wire(kernel: object) {',
        '  return createToolSpecs(kernel);',
        '}',
        '',
      ].join('\n'),
      reason: /must receive ReviewToolService, not the raw ReviewKernel/u,
    },
  ],
  'MCP tool code cannot reference or construct a ReviewKernel outside the typed adapters': [
    {
      file: 'packages/transport-mcp/bypass-kernel.ts',
      source: [
        "import type { ReviewKernel } from '@cospace/review-core';",
        'export async function bypass(kernel: ReviewKernel) {',
        "  return kernel.readReviewDocument('doc');",
        '}',
        '',
      ].join('\n'),
      reason: /must use ReviewToolService, not reference ReviewKernel directly/u,
    },
    {
      file: 'packages/transport-mcp/construct-kernel.ts',
      source: [
        "import { ReviewKernel } from '@cospace/review-core';",
        'export const bypass = (storage: ConstructorParameters<typeof ReviewKernel>[0]) =>',
        '  new ReviewKernel(storage);',
        '',
      ].join('\n'),
      reason: /must not construct a ReviewKernel/u,
    },
  ],
});
