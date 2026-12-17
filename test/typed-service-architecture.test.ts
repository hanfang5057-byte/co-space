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

test('broad object or index-signature business service interfaces are rejected', async () => {
  const files = await workspaceSources();
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/weak-service.ts',
            [
              'export type ToolService = object;',
              'export type CollaborationService = object | null;',
              'export type ReviewPort = Record<string, unknown>;',
              '',
            ].join('\n'),
          ),
        ],
        root,
      ),
    /broad business service type/u,
  );
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/indexed-service.ts',
            'export interface ToolService { [name: string]: unknown }\n',
          ),
        ],
        root,
      ),
    /unconstrained index-signature service/u,
  );
});

test('string-keyed invocation and business-layer reflection are rejected', async () => {
  const files = await workspaceSources();
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/dynamic-service.ts',
            [
              'export async function invokeService(',
              '  service: { readDocument(id: string): Promise<unknown> },',
              '  methodName: string,',
              '  args: unknown[],',
              ') {',
              '  const method = Reflect.get(service, methodName);',
              '  return Reflect.apply(method, service, args);',
              '}',
              '',
            ].join('\n'),
          ),
        ],
        root,
      ),
    /invokeService[\s\S]*Reflect\.get/u,
  );
  assert.throws(
    () =>
      assertTypedServiceArchitecture(
        [
          ...files,
          extra(
            'packages/transport-mcp/reflecting-service.ts',
            'export const peek = (service: { read(id: string): Promise<unknown> }, name: string) => Reflect.get(service, name);\n',
          ),
        ],
        root,
      ),
    /must not use Reflect\.get\/Reflect\.apply/u,
  );
});

test('runtime Proxies and computed service member dispatch are rejected', async () => {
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
            'packages/transport-mcp/computed-service.ts',
            'export const call = (service: { read(id: string): Promise<unknown> }, name: "read") => service[name]("doc-1");\n',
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
              'declare const raw: unknown;',
              'export const service = raw as unknown as { read(id: string): Promise<void> };',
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
      ],
      root,
    ),
  );
});
