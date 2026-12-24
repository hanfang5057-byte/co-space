import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { scanUsage } from '../scripts/check-ui-usage.mts';
import { evaluateResidue, type ResidueFinding } from '../scripts/check-residue.mts';

test('removing the final production consumer reports unchanged definitions in their own namespace', () => {
  const files = new Map([
    [
      'packages/review-ui/src/shared.css',
      '.shared:is(.lost,.kept), .cm-editor .milkdown .tone-dark { color:red }',
    ],
    ['packages/locales/review/en.json', '{"same":"Same","tool.title":"Title"}'],
    ['packages/locales/extension/en.json', '{"same":"Same","name":"Name","popup.dark":"Dark"}'],
    ['apps/browser-extension/manifest.json', '{"name":"__MSG_extension_name__"}'],
    ['apps/browser-extension/index.html', '<main class="shared"></main>'],
    [
      'apps/browser-extension/popup.tsx',
      'const view = <div className={`tone-${mode}`}>{t("same")}{t(`popup.${mode}`)}</div>',
    ],
    [
      'adapters/dsh/client/card.tsx',
      'const labels={a:"tool.title"};t(labels[id]);el.classList.add("kept")',
    ],
    ['packages/review-ui/src/shared.test.tsx', '<i className="lost">{t("same")}</i>'],
    ['apps/browser-extension/_locales/en/messages.json', '{"same":"same"}'],
  ]);
  const consumer = 'packages/review-ui/src/component.tsx';
  files.set(consumer, '<i className="lost">{t("same")}</i>');
  const before = scanUsage(files);
  assert.deepEqual(before.map((item) => [item.symbol, item.kind]).sort(), [
    ['cm-editor', 'external'],
    ['milkdown', 'external'],
    ['popup.dark', 'dynamic'],
    ['tone-dark', 'dynamic'],
  ]);
  files.delete(consumer);
  const added = scanUsage(files).filter((item) => item.kind === 'unused');
  assert.deepEqual(added.map((item) => [item.rule, item.path, item.symbol]).sort(), [
    ['css', 'packages/review-ui/src/shared.css', 'lost'],
    ['review', 'packages/locales/review/en.json', 'same'],
  ]);
  assert.ok(added.every((item) => item.evidence));
});

test('adjacent expressions do not mask every orphan, and indirect map references remain advisory', () => {
  const results = scanUsage(
    new Map([
      ['packages/review-ui/src/x.css', '.orphan,.active,.idle{color:red}'],
      ['packages/review-ui/src/x.tsx', 'el.className=`${on?"active":"idle"}${suffix}`'],
      ['packages/review-ui/src/map.ts', 'export const statuses={waiting:"status.pending"}'],
      ['packages/locales/review/en.json', '{"status.pending":"Pending"}'],
    ]),
  );
  assert.deepEqual(
    results.map((r) => [r.symbol, r.kind]),
    [
      ['orphan', 'unused'],
      ['status.pending', 'dynamic'],
    ],
  );
});

test('keys passed through helper functions are review candidates', () => {
  const results = scanUsage(
    new Map([
      ['apps/browser-extension/popup.tsx', 'agentCopyLabel(id,"popup.agent.copy")'],
      ['packages/locales/extension/en.json', '{"popup.agent.copy":"Copy"}'],
    ]),
  );
  assert.equal(results[0]?.kind, 'dynamic');
});

test('real preview, popup and conflict entries use their bound translator, even for overlapping keys', () => {
  const files = new Map<string, string>();
  for (const entry of ['preview-entry', 'popup-entry', 'conflict-page']) {
    const path = 'apps/browser-extension/' + entry + '.tsx';
    files.set(path, readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
  }
  const keys = JSON.stringify({
    'empty.loading': '',
    'popup.bridge.forbidden': '',
    'popup.conflict.stepOne': '',
  });
  for (const name of ['review', 'extension'])
    files.set('packages/locales/' + name + '/en.json', keys);
  assert.deepEqual(
    scanUsage(files).map((r) => [r.rule, r.symbol, r.kind]),
    [
      ['review', 'popup.bridge.forbidden', 'unused'],
      ['review', 'popup.conflict.stepOne', 'unused'],
      ['extension', 'empty.loading', 'unused'],
    ],
  );
});

test('concatenated translation keys preserve static fragments and the translator namespace', () => {
  const files = new Map([
    [
      'apps/browser-extension/labels.ts',
      `
      import {translateExtension as t, translateReview as shared} from './i18n.ts';
      t('popup.' + mode);
      const label = shared;
      label('panel.' + state + '.title');
      t('always.' + 'known');
    `,
    ],
    ['packages/locales/extension/en.json', '{"popup.dark":"","other.dark":"","always.known":""}'],
    [
      'packages/locales/review/en.json',
      '{"popup.dark":"","panel.open.title":"","panel.open.body":""}',
    ],
  ]);
  const findings = scanUsage(files);
  assert.deepEqual(
    findings.map((r) => [r.rule, r.symbol, r.kind]),
    [
      ['review', 'popup.dark', 'unused'],
      ['review', 'panel.open.title', 'dynamic'],
      ['review', 'panel.open.body', 'unused'],
      ['extension', 'popup.dark', 'dynamic'],
      ['extension', 'other.dark', 'unused'],
    ],
  );
  assert.match(
    findings.find((r) => r.symbol === 'popup.dark' && r.rule === 'extension')?.evidence ?? '',
    /extension:popup\.\*/,
  );
});

const MILKDOWN_BULLET_BRANCH =
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block li .label-wrapper .label.bullet svg';
const MILKDOWN_CHILDREN_BRANCH =
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block li .children';
const MILKDOWN_LIST_ITEM_BRANCH =
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block > .list-item';

const residueGate = (files: Map<string, string>) =>
  evaluateResidue(
    scanUsage(files).map((item): ResidueFinding => ({
      rule: item.rule,
      path: item.path,
      symbol: item.symbol,
      kind: item.kind === 'unused' ? 'blocking' : 'warning',
      evidence: item.evidence,
    })),
  );

test('reviewed Milkdown branches stay advisory while orphan CoSpace classes block', () => {
  const files = new Map([
    [
      'packages/review-ui/src/space.css',
      `${MILKDOWN_BULLET_BRANCH} {} ${MILKDOWN_CHILDREN_BRANCH} {} ${MILKDOWN_LIST_ITEM_BRANCH} {} .space-orphan {}`,
    ],
  ]);
  const results = scanUsage(files);
  assert.deepEqual(
    results
      .filter((item) => ['bullet', 'children', 'list-item'].includes(item.symbol))
      .map((item) => [item.symbol, item.kind])
      .sort(),
    [
      ['bullet', 'external'],
      ['children', 'external'],
      ['list-item', 'external'],
    ],
  );
  const gate = residueGate(files);
  assert.equal(gate.ok, false);
  assert.ok(gate.problems.some((problem) => problem.includes('space-orphan')));
});

test('runtime-emitted HTML classes and the theme root class count as production consumers', () => {
  const results = scanUsage(
    new Map([
      [
        'packages/review-ui/src/render.ts',
        'export const html = `<pre class="space-code-block"><input class=\'space-task-checkbox\'></pre><code class="language-${lang} space-src">${body}</code>`;',
      ],
      ['packages/review-ui/src/theme/tokens.json', '{"rootClass":"cospace-theme"}'],
      [
        'packages/review-ui/src/theme/base.css',
        ':where(.cospace-theme) { color:red } .space-code-block{} .space-task-checkbox{} .space-src{} .language-js{} .space-orphan{}',
      ],
    ]),
  );
  assert.deepEqual(
    results
      .filter((r) => r.rule === 'css')
      .map((r) => [r.symbol, r.kind])
      .sort(),
    [
      ['language-js', 'dynamic'],
      ['space-orphan', 'unused'],
    ],
  );
});

test('data-class and plain text lookalikes do not count as HTML consumers', () => {
  const results = scanUsage(
    new Map([
      [
        'packages/review-ui/src/render.ts',
        `export const markup = \`<div data-class="space-orphan" class="space-real">class="space-quoted"</div>\`;
         export const shadow = '<span data-class="space-orphan"></span>';
         export const text = 'class="space-quoted"';`,
      ],
      [
        'packages/review-ui/src/space.css',
        '.space-orphan { color:red } .space-quoted { color:blue } .space-real { color:green }',
      ],
    ]),
  );
  assert.deepEqual(results.map((item) => [item.symbol, item.kind]).sort(), [
    ['space-orphan', 'unused'],
    ['space-quoted', 'unused'],
  ]);
});

const unreviewedMilkdownCases: ReadonlyArray<readonly [string, string, string]> = [
  ['global same-name rule', `${MILKDOWN_BULLET_BRANCH} {} .bullet {}`, 'bullet'],
  ['comma branch', `${MILKDOWN_BULLET_BRANCH}, .bullet { color:red }`, 'bullet'],
  ['sibling combinator', '.milkdown + .bullet { color:red }', 'bullet'],
  ['negated editor marker', ':not(.milkdown) .bullet { color:red }', 'bullet'],
  [':is() nested occurrence', `${MILKDOWN_BULLET_BRANCH} {} :is(.bullet) { color:red }`, 'bullet'],
  [
    ':where() nested occurrence',
    `${MILKDOWN_BULLET_BRANCH} {} :where(.milkdown .bullet) { color:red }`,
    'bullet',
  ],
  [
    'outside editor ancestor',
    `${MILKDOWN_BULLET_BRANCH} {} .orphan .milkdown .bullet { color:red }`,
    'bullet',
  ],
  [
    'mixed reviewed and unreviewed rules',
    `${MILKDOWN_CHILDREN_BRANCH} {} .children { color:red }`,
    'children',
  ],
];

for (const [label, css, symbol] of unreviewedMilkdownCases) {
  test(`unreviewed Milkdown-like rule fails the final residue gate: ${label}`, () => {
    const gate = residueGate(new Map([['packages/review-ui/src/space.css', css]]));
    assert.equal(gate.ok, false);
    assert.ok(
      gate.problems.some((problem) => problem.includes(symbol)),
      JSON.stringify(gate.problems),
    );
  });
}

test('ProseMirror table selections are external only in the editor selection rules', () => {
  const branch = '.space-milkdown-root .ProseMirror .selectedCell';
  const classify = (css: string, path = 'packages/review-ui/src/space.css') =>
    scanUsage(new Map([[path, css]])).find((item) => item.symbol === 'selectedCell')?.kind;
  const rules = branch + ' {} ' + branch + '::after {}';
  assert.equal(classify(rules), 'external');
  assert.equal(classify(rules + ' .selectedCell {}'), 'unused');
  assert.equal(classify(branch + ' button {}'), 'unused');
  assert.equal(classify(rules, 'packages/review-ui/src/other.css'), 'unused');
});
