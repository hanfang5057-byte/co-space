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
