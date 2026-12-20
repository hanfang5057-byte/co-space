import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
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
