import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const checker = path.join(root, 'scripts/verify-adapter-boundaries.mts');

test('the architecture CLI exits non-zero for a boundary violation', (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'cospace-boundaries-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  for (const entry of ['package.json', 'tsconfig.json', 'packages', 'adapters', 'apps']) {
    cpSync(path.join(root, entry), path.join(workspace, entry), {
      recursive: true,
      filter: (source) =>
        !['node_modules', 'dist', 'target', 'desktop'].includes(path.basename(source)),
    });
  }
  symlinkSync(path.join(root, 'node_modules'), path.join(workspace, 'node_modules'), 'junction');
  const probe = 'packages/transport-mcp/architecture-probe.ts';
  writeFileSync(path.join(workspace, probe), "export const host = 'DSH';\n");
  const env = { ...process.env };
  delete env.NODE_V8_COVERAGE;
  const run = spawnSync(process.execPath, [checker, '--root', workspace], {
    encoding: 'utf8',
    env,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(
    run.stderr,
    /packages\/transport-mcp\/architecture-probe\.ts crosses its host-neutral package boundary/u,
  );
});
