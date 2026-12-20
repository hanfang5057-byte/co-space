import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { eslintInvocation } from '../scripts/lib/workspace-lint.mts';

const root = path.resolve(import.meta.dirname, '..');

test('installer scope requires each discovered file to run its native cases', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'cospace-installer-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, 'test'));
  const run = (ci = true) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CI: String(ci) };
    delete env.NODE_TEST_CONTEXT;
    return spawnSync(
      process.execPath,
      [path.join(root, 'scripts/check-scope.mts'), 'scope', 'installer'],
      {
        cwd,
        env,
        encoding: 'utf8',
      },
    );
  };
  const passing = "test('native', () => {});";
  const other =
    process.platform === 'win32'
      ? 'install.sh targets macOS and Linux'
      : 'PowerShell is not installed';
  const write = (name: string, body: string) =>
    writeFileSync(
      path.join(cwd, 'test', name + '.test.mjs'),
      "import test from 'node:test';" + body,
    );
  write('install-skill-update', passing);
  write('release-install', passing);
  const skipped = `test('other', {skip: '${other}'}, () => {});`;
  write('install-extra', skipped);
  assert.equal(run().status, 1);
  write('install-extra', passing + skipped);
  const ok = run(false);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  if (process.platform === 'win32') assert.equal(run().status, 0);
  write(
    'install-extra',
    passing + "test('PowerShell', {skip: 'PowerShell is not installed'}, () => {});",
  );
  const missing = run();
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /1 skipped or TODO/u);
  write('install-extra', passing + "test.skip('missing native tool', () => {});");
  assert.equal(run().status, 1);
});

test('the workspace lint invocation does not cache cross-file type results', () => {
  const invocation = eslintInvocation(root);
  assert.doesNotMatch(invocation.args.join(' '), /--cache(?:-location|-strategy)?\b/u);
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    scripts?: { lint?: string };
  };
  assert.ok(manifest.scripts?.lint);
  assert.doesNotMatch(manifest.scripts.lint, /--cache(?:-location|-strategy)?\b/u);
});

test('changing an imported return type to a Promise is reported even with a warm cache', (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'cospace-lint-warm-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  symlinkSync(path.join(root, 'node_modules'), path.join(workspace, 'node_modules'), 'junction');
  copyFileSync(path.join(root, 'eslint.config.mjs'), path.join(workspace, 'eslint.config.mjs'));
  writeFileSync(
    path.join(workspace, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          allowImportingTsExtensions: true,
        },
        include: ['*.ts'],
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    path.join(workspace, 'dep.ts'),
    'export function value(): number {\n  return 1;\n}\n',
  );
  writeFileSync(path.join(workspace, 'caller.ts'), "import { value } from './dep.ts';\nvalue();\n");
  const invocation = eslintInvocation(workspace, ['caller.ts', 'dep.ts']);
  const run = () =>
    spawnSync(invocation.command, invocation.args, {
      cwd: workspace,
      encoding: 'utf8',
    });

  const initial = run();
  assert.equal(initial.status, 0, initial.stdout + initial.stderr);

  writeFileSync(
    path.join(workspace, 'dep.ts'),
    'export function value(): Promise<number> {\n  return Promise.resolve(1);\n}\n',
  );
  const changed = run();
  assert.notEqual(changed.status, 0, changed.stdout + changed.stderr);
  assert.match(changed.stdout + changed.stderr, /no-floating-promises|Promises must be awaited/u);
});
