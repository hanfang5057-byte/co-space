import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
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

async function workspaceSources(): Promise<TypedServiceSource[]> {
  return (
    await Promise.all(
      ['packages/transport-mcp', 'packages/host-api', 'adapters/dsh', 'apps/browser-extension'].map(
        sources,
      ),
    )
  ).flat();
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

test('broad service contracts are rejected by their type, without relying on names', async () => {
  const files = await workspaceSources();
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/backend.ts',
            [
              'export interface Backend { [name: string]: unknown }',
              'export type DispatchMap = object;',
              'export type CapabilityBag = Record<string, unknown>;',
              '',
            ].join('\n'),
          ),
        ],
        root,
      ),
    /exported service-layer contract must not be a broad object or unconstrained index signature/u,
  );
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

test('reflection is rejected regardless of the weak parameter name', async () => {
  const files = await workspaceSources();
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/reflecting-backend.ts',
            [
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
          ),
        ],
        root,
      ),
    /Reflect\.get\/Reflect\.apply/u,
  );
});

test('service-port aliases, type aliases, and legal key types cannot use computed dispatch', async () => {
  const files = await workspaceSources();
  const dynamicAccess = /computed access cannot dispatch ReviewToolService capabilities/u;
  const cases = [
    [
      'aliased variable',
      [
        "import type { ReviewToolService } from '@cospace/transport-mcp/service';",
        'export function call(service: ReviewToolService, key: keyof ReviewToolService) {',
        '  const alias = service;',
        '  return alias[key];',
        '}',
        '',
      ].join('\n'),
    ],
    [
      'type alias with a string-literal key',
      [
        "import type { ReviewToolService } from '@cospace/transport-mcp/service';",
        'type PortAlias = ReviewToolService;',
        'export function call(port: PortAlias) {',
        "  return port['readDocument']('doc-1');",
        '}',
        '',
      ].join('\n'),
    ],
    [
      'typed handler map keyed by the port contract',
      [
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
    ],
  ] as const;
  for (const [label, source] of cases) {
    assert.throws(
      () =>
        assertTypedServiceArchitecture(
          [...files, extra(`packages/transport-mcp/${label.replaceAll(' ', '-')}.ts`, source)],
          root,
        ),
      dynamicAccess,
      label,
    );
  }
});

test('runtime Proxies and dynamically invoked weak service maps are rejected', async () => {
  const files = await workspaceSources();
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/proxy-service.ts',
            'export const service = new Proxy({}, { get: () => undefined });\n',
          ),
        ],
        root,
      ),
    /runtime Proxy dispatch/u,
  );
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/bare-dispatch.ts',
            [
              'export function dispatch(',
              '  backend: Record<string, (...args: unknown[]) => unknown>,',
              '  operation: string,',
              ') {',
              '  return backend[operation]();',
              '}',
              '',
            ].join('\n'),
          ),
        ],
        root,
      ),
    /dynamic service dispatch/u,
  );
});

test('unsafe assertions and raw kernel wiring cannot escape the service port', async () => {
  const files = await workspaceSources();
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/escaped-service.ts',
            [
              "import type { ReviewToolService } from '@cospace/transport-mcp/service';",
              'export function erase(service: ReviewToolService) {',
              '  return service as Record<string, unknown>;',
              '}',
              'declare const raw: unknown;',
              'export const service = raw as unknown as ReviewToolService;',
              'export const nothing = raw as never;',
              '',
            ].join('\n'),
          ),
        ],
        root,
      ),
    /unsafe type assertion/u,
  );
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'adapters/dsh/server/raw-kernel-wiring.ts',
            [
              'import { createToolSpecs } from "@cospace/transport-mcp/handlers";',
              'export function wire(kernel: object) {',
              '  return createToolSpecs(kernel);',
              '}',
              '',
            ].join('\n'),
          ),
        ],
        root,
      ),
    /must receive ReviewToolService, not the raw ReviewKernel/u,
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

test('MCP tool code cannot reference or construct a ReviewKernel outside the typed adapters', async () => {
  const files = await workspaceSources();
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/bypass-kernel.ts',
            [
              "import type { ReviewKernel } from '@cospace/review-core';",
              'export async function bypass(kernel: ReviewKernel) {',
              "  return kernel.readReviewDocument('doc');",
              '}',
              '',
            ].join('\n'),
          ),
        ],
        root,
      ),
    /must use ReviewToolService, not reference ReviewKernel directly/u,
  );
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/construct-kernel.ts',
            [
              "import { ReviewKernel } from '@cospace/review-core';",
              'export const bypass = (storage: ConstructorParameters<typeof ReviewKernel>[0]) =>',
              '  new ReviewKernel(storage);',
              '',
            ].join('\n'),
          ),
        ],
        root,
      ),
    /must not construct a ReviewKernel/u,
  );
});
