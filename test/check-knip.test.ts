import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectKnip } from '../scripts/check-knip.mts';

const fixtureConfig = {
  ignoreExportsUsedInFile: true,
  include: ['classMembers'],
  entry: ['src/index.ts!', 'test/**/*.test.ts'],
  project: ['src/**/*.ts!', 'test/**/*.ts'],
};

function fixture(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-knip-'));
  mkdirSync(path.join(root, 'src'));
  mkdirSync(path.join(root, 'test'));
  mkdirSync(path.join(root, 'scripts'));
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'cospace-knip-fixture',
      private: true,
      type: 'module',
      dependencies: { 'unused-dependency': '1.0.0' },
    }),
  );
  writeFileSync(path.join(root, 'knip.json'), JSON.stringify(fixtureConfig));
  writeFileSync(
    path.join(root, 'src/index.ts'),
    `import { used, mode, Counter, usedInProd } from './used.ts';
import value from './lib.ts';

export function publicApi() {
  return used() + mode() + usedInProd() + new Counter().usedMember() + value;
}
`,
  );
  writeFileSync(
    path.join(root, 'src/used.ts'),
    `export function used() {
  return sameFileExport();
}

export function sameFileExport() {
  return 1;
}

export function unused() {
  return 0;
}

export class UnusedClass {}

export class Counter {
  usedMember() {
    return 1;
  }

  unusedMember() {
    return 2;
  }

  onlyTestMember() {
    return 3;
  }
}

export enum Mode {
  Used = 'used',
  Unused = 'unused',
}

export function mode() {
  return Mode.Used;
}

export function usedInProd() {
  return 'production';
}

export function onlyTest() {
  return 'test';
}
`,
  );
  writeFileSync(path.join(root, 'src/orphan.ts'), 'export const orphan = 1;\n');
  writeFileSync(
    path.join(root, 'src/island-a.ts'),
    "import { islandB } from './island-b.ts';\nexport const islandA = () => islandB();\n",
  );
  writeFileSync(
    path.join(root, 'src/island-b.ts'),
    "import { islandA } from './island-a.ts';\nexport const islandB = () => 1 + (typeof islandA === 'function' ? 0 : 0);\n",
  );
  writeFileSync(
    path.join(root, 'src/lib.ts'),
    'export function a() {\n  return 1;\n}\nexport default a;\n',
  );
  writeFileSync(
    path.join(root, 'src/tool-only.ts'),
    'export function toolOnly() {\n  return 1;\n}\n',
  );
  writeFileSync(path.join(root, 'src/leaf.ts'), 'export const leaf = 1;\n');
  writeFileSync(
    path.join(root, 'src/parent.ts'),
    "import { leaf } from './leaf.ts';\nexport function parent() {\n  return leaf;\n}\n",
  );
  writeFileSync(
    path.join(root, 'scripts/tool.mts'),
    "import { toolOnly } from '../src/tool-only.ts';\nconsole.log(toolOnly());\n",
  );
  writeFileSync(
    path.join(root, 'test/only.test.ts'),
    "import { onlyTest, Counter } from '../src/used.ts';\nimport { toolOnly } from '../src/tool-only.ts';\nimport { parent } from '../src/parent.ts';\nconsole.log(onlyTest(), new Counter().onlyTestMember(), toolOnly(), parent());\n",
  );
  return root;
}

test('Knip reports unused files, symbols, members, dependencies and test-only references', (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = inspectKnip(root, { required: ['src/index.ts', 'test/only.test.ts'] });
  const find = (rule: string, file: string, symbol?: string, parent?: string) =>
    result.findings.find(
      (finding) =>
        finding.rule === rule &&
        finding.path === file &&
        finding.symbol === symbol &&
        finding.parent === parent,
    );

  for (const file of ['src/orphan.ts', 'src/island-a.ts', 'src/island-b.ts'])
    assert.equal(find('unused-file', file)?.classification, 'unused', file);
  assert.equal(find('unused-export', 'src/used.ts', 'unused')?.classification, 'unused');
  assert.equal(find('unused-export', 'src/used.ts', 'UnusedClass')?.classification, 'unused');
  assert.equal(
    find('unused-class-member', 'src/used.ts', 'unusedMember', 'Counter')?.classification,
    'dynamic-candidate',
  );
  assert.equal(
    find('unused-dependency', 'package.json', 'unused-dependency')?.classification,
    'unused',
  );
  assert.equal(find('unused-export', 'src/used.ts', 'sameFileExport'), undefined);
  const duplicate = find('duplicate-export', 'src/lib.ts', 'a|default');
  assert.ok(duplicate, 'Knip duplicate exports must be parsed by group');
  assert.equal(find('duplicate-dependency', 'src/lib.ts', 'a|default'), undefined);
  const member = find('unused-class-member', 'src/used.ts', 'onlyTestMember', 'Counter');
  assert.equal(member?.classification, 'test-only');
  assert.equal(member?.advisory, true, 'test-only dynamic members need manual verification');
  assert.match(member?.testReferences.join(',') ?? '', /test\/only\.test\.ts/);
  const tool = find('unused-file', 'src/tool-only.ts');
  assert.equal(tool?.classification, 'test-only');
  assert.match(tool?.testReferences.join(',') ?? '', /test\/only\.test\.ts/);
  assert.match(tool?.toolReferences.join(',') ?? '', /scripts\/tool\.mts/);
  const leaf = find('unused-file', 'src/leaf.ts');
  assert.equal(leaf?.classification, 'test-only');
  assert.deepEqual(leaf?.testReferences, []);
  assert.deepEqual(leaf?.indirectReferences, ['src/parent.ts']);
  assert.deepEqual(leaf?.references, ['src/parent.ts']);
  assert.equal(find('unused-export', 'src/used.ts', 'onlyTest')?.classification, 'test-only');
  assert.match(
    find('unused-export', 'src/used.ts', 'onlyTest')?.references.join(',') ?? '',
    /test\/only\.test\.ts/,
  );
  assert.equal(
    find('unused-export', 'src/index.ts', 'publicApi')?.classification,
    'public-candidate',
  );
  assert.ok(result.summary.testOnly > 0);
  assert.ok(result.summary.publicCandidates > 0);
  assert.ok(result.summary.dynamicCandidates > 0);
});

test('Knip wrapper fails when a required input disappears', (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(
    () => inspectKnip(root, { required: ['src/missing.ts'] }),
    /Missing required Knip input\(s\): src\/missing\.ts/u,
  );
});

test('Knip wrapper fails with a clear error when the scan cannot produce a report', (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'knip.json'), '{');
  assert.throws(() => inspectKnip(root, { required: ['src/index.ts'] }), /Knip full scan failed/u);
});
