import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { scanUsage } from '../scripts/check-ui-usage.mts';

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

test('third-party editor classes scoped under Milkdown stay advisory while orphan CoSpace classes block', () => {
  const results = scanUsage(
    new Map([
      [
        'packages/review-ui/src/space.css',
        '.milkdown .milkdown-list-item-block > .list-item .bullet, .milkdown .children { color:red } .space-orphan { color:red }',
      ],
    ]),
  );
  assert.deepEqual(results.map((r) => [r.symbol, r.kind]).sort(), [
    ['bullet', 'external'],
    ['children', 'external'],
    ['list-item', 'external'],
    ['milkdown', 'external'],
    ['milkdown-list-item-block', 'external'],
    ['space-orphan', 'unused'],
  ]);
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

test('editor exemptions stay scoped to source-backed Milkdown classes and descendants', () => {
  const results = scanUsage(
    new Map([
      [
        'packages/review-ui/src/space.css',
        '.milkdown .bullet { color:red } .bullet { color:blue } .orphan .milkdown { color:green } .milkdown .unrelated { color:black }',
      ],
    ]),
  );
  assert.deepEqual(results.map((item) => [item.symbol, item.kind]).sort(), [
    ['bullet', 'unused'],
    ['milkdown', 'external'],
    ['orphan', 'unused'],
    ['unrelated', 'unused'],
  ]);
});

test('editor exemptions require a positive descendant or child combinator from a real marker', () => {
  const results = scanUsage(
    new Map([
      [
        'packages/review-ui/src/space.css',
        '.milkdown + .bullet { color:red } :not(.milkdown) .children { color:blue } .milkdown .list-item { color:green }',
      ],
    ]),
  );
  assert.deepEqual(results.map((item) => [item.symbol, item.kind]).sort(), [
    ['bullet', 'unused'],
    ['children', 'unused'],
    ['list-item', 'external'],
    ['milkdown', 'external'],
  ]);
});
