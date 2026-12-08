import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareDshVersions } from './support/dsh-version.ts';

/**
 * Guard the seams this plugin binds to against a DSH upgrade.
 *
 * The other DSH tests run against hand-written stubs, so they stay green when a
 * host release renames a service, a route option, a tool-registry method, or a
 * Client slot. These checks read a DSH source checkout or installed package
 * selected for this run and fail on that kind of drift. They skip when neither
 * is available, so keep the isolated-host smoke check on the
 * release checklist for hosts without a local checkout.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(path.join(root, 'adapters/dsh/package.json'), 'utf8'));
const range = manifest.engines?.dsh ?? '';
const clientPackages = manifest.dsh?.client?.inject ?? [];
const appInstall = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli';

/** Slots this plugin registers; a renamed or removed slot leaves the UI inert. */
const SLOTS = [
  'main',
  'sidebar.panellist',
  'conversation.user.text.node',
  'sidebar.right.pane.tab',
  'sidebar.right.pane.tab.title',
  'shell.overlay',
];

interface Install {
  directory: string;
  name: string;
  version: string;
}

function locateInstall(): Install | null {
  const candidates = [process.env.COSPACE_DSH_INSTALL, process.env.DSH_INSTALL_DIR, appInstall];
  for (const candidate of candidates.filter((value): value is string => Boolean(value))) {
    const directory = path.resolve(candidate);
    const manifestPath = path.join(directory, 'package.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const installed = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (
        typeof installed.name === 'string' &&
        installed.name.startsWith('@deepseek-ai/dsh') &&
        typeof installed.version === 'string'
      ) {
        return { directory, name: installed.name, version: installed.version };
      }
    } catch {
      // Not a package directory; try the next candidate.
    }
  }
  return null;
}

/** Walk up from the CLI package to a source checkout root, when there is one. */
function locateSourceRoot(directory: string): string | null {
  let current = directory;
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(current, 'packages/bundle/web-app/package.json'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function resolveFrom(base: string, name: string): boolean {
  const require = createRequire(path.join(base, 'package.json'));
  return [`${name}/package.json`, name].some((target) => {
    try {
      require.resolve(target);
      return true;
    } catch {
      return false;
    }
  });
}

function workspacePackageNames(sourceRoot: string): Set<string> {
  const directory = path.join(sourceRoot, 'packages');
  if (!existsSync(directory)) return new Set();
  const names = new Set<string>();
  const pending: string[] = [directory];
  while (pending.length > 0) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        ['node_modules', 'lib', 'dist', 'test', 'tests'].includes(entry.name)
      )
        continue;
      const child = path.join(current, entry.name);
      const manifestPath = path.join(child, 'package.json');
      if (existsSync(manifestPath)) {
        try {
          const name = JSON.parse(readFileSync(manifestPath, 'utf8')).name;
          if (typeof name === 'string') names.add(name);
        } catch {
          /* unreadable */
        }
      }
      pending.push(child);
    }
  }
  return names;
}

/** Read every Client source once, stopping as soon as `wanted` is covered. */
function coveredByClientSources(sourceRoot: string, wanted: readonly string[]): Set<string> {
  const covered = new Set<string>();
  const pending: string[] = [path.join(sourceRoot, 'packages/client')];
  while (pending.length > 0 && covered.size < wanted.length) {
    const directory = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'lib') continue;
        pending.push(target);
        continue;
      }
      if (!/\.(?:ts|tsx|js|jsx)$/.test(entry.name)) continue;
      let text: string;
      try {
        if (statSync(target).size > 2_000_000) continue;
        text = readFileSync(target, 'utf8');
      } catch {
        continue;
      }
      for (const slot of wanted) {
        if (!covered.has(slot) && (text.includes(`'${slot}'`) || text.includes(`"${slot}"`)))
          covered.add(slot);
      }
      if (covered.size === wanted.length) break;
    }
  }
  return covered;
}

const install = locateInstall();
const sourceRoot = install ? locateSourceRoot(install.directory) : null;

function skipWithoutInstall(t: import('node:test').TestContext): boolean {
  if (install) return false;
  t.skip(
    'no DSH source or installation found; set COSPACE_DSH_INSTALL or DSH_INSTALL_DIR to its package directory',
  );
  return true;
}

test('the selected DSH source or installation is a host this package supports', (t) => {
  if (skipWithoutInstall(t)) return;
  if (!install) return;
  // `>=<floor>` admits later releases, so the guard checks the installed host
  // against the floor instead of naming one exact version.
  const floor = /^>=(.+)$/.exec(range)?.[1];
  assert.ok(floor, 'the seam check needs a ">=<floor>" engines.dsh requirement');
  assert.ok(
    compareDshVersions(install.version, floor) >= 0,
    `installed DSH ${install.version} is older than the supported floor (${range}); re-verify the seams before lowering it`,
  );
});

test('every package the plugin injects ships with the installed DSH', (t) => {
  if (skipWithoutInstall(t)) return;
  if (!install) return;
  const bases = [
    install.directory,
    sourceRoot && path.join(sourceRoot, 'packages/bundle/web-app'),
    sourceRoot,
  ].filter(
    (base): base is string =>
      typeof base === 'string' && existsSync(path.join(base, 'package.json')),
  );
  const shipped = sourceRoot ? workspacePackageNames(sourceRoot) : new Set<string>();
  const missing = clientPackages.filter(
    (name: string) => !shipped.has(name) && !bases.some((base) => resolveFrom(base, name)),
  );
  assert.deepEqual(
    missing,
    [],
    'the installed DSH no longer provides these Client packages; update dsh.client.inject and the client entry',
  );
});

test('the host seams the plugin binds to still exist', (t) => {
  if (skipWithoutInstall(t)) return;
  if (!sourceRoot) {
    t.skip('the installed DSH ships no source layout; rely on the isolated-host smoke check');
    return;
  }
  if (!install) return;
  const read = (...candidates: string[]): string => {
    const relative = candidates.find((candidate) => existsSync(path.join(sourceRoot, candidate)));
    assert.ok(relative, `none of the DSH source files exist: ${candidates.join(', ')}`);
    if (!relative) throw new Error('DSH source file missing');
    return readFileSync(path.join(sourceRoot, relative), 'utf8');
  };

  // Route admission: the plugin registers `auth: 'required'` and relies on the
  // Host passing the admitted Peer as the handler's trailing argument.
  const webserver = read(
    'packages/host/webserver/src/index.ts',
    'packages/host/webserver/lib/types/index.d.ts',
  );
  assert.match(
    webserver,
    /WebAuthPolicy = 'anonymous' \| 'required' \| 'deny'/,
    'the web-server auth policy literals changed',
  );
  assert.match(
    webserver,
    /handler: \(req: IncomingMessage, res: ServerResponse, peer\?: PeerScope\)/,
    'the route handler signature no longer receives the admitted Peer',
  );

  // Native tool registration: one ToolDefinition, returned disposer.
  // DSH 0.2.3-alpha.2 spells the parameter `definition` and accepts optional
  // registration options; alpha.3 and later spell it `tool`. Both contracts
  // accept the same single ToolDefinition the plugin passes.
  const tools = read(
    'packages/core/tools/src/index.ts',
    'packages/core/tools/lib/types/index.d.ts',
  );
  assert.match(
    tools,
    /register\((?:tool|definition): ToolDefinition(?:, [^)]*)?\): \(\) => void/,
    'the tool-registry register signature changed',
  );

  // Tool guidance placement reads this named section order.
  assert.match(
    read('packages/core/system-prompt/src/index.ts'),
    /MCP_SERVERS/,
    'the MCP_SERVERS prompt section is gone',
  );
});

test('every Client slot the plugin registers still exists', (t) => {
  if (skipWithoutInstall(t)) return;
  if (!install) return;
  if (!sourceRoot) {
    t.skip('the installed DSH ships no Client sources; rely on the isolated-host smoke check');
    return;
  }
  const covered = coveredByClientSources(sourceRoot, SLOTS);
  const missing = SLOTS.filter((slot) => !covered.has(slot));
  assert.deepEqual(
    missing,
    [],
    'the installed DSH no longer declares these slots; update the client entry',
  );
});
