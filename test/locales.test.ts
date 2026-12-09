import { test } from 'node:test';
import assert from 'node:assert/strict';
import reviewEn from '../packages/locales/review/en.json' with { type: 'json' };
import reviewZh from '../packages/locales/review/zh.json' with { type: 'json' };
import extensionEn from '../packages/locales/extension/en.json' with { type: 'json' };
import extensionZh from '../packages/locales/extension/zh.json' with { type: 'json' };
import { buildLocaleArtifacts } from '../packages/locales/generator.mjs';

test('canonical locale catalogs generate complete Chrome locales', () => {
  const artifacts = buildLocaleArtifacts({ reviewEn, reviewZh, extensionEn, extensionZh });
  assert.equal(Object.keys(artifacts.messages.en).length, Object.keys(artifacts.map).length);
  assert.equal(Object.keys(artifacts.messages.zh_CN).length, Object.keys(artifacts.map).length);
  assert.equal(artifacts.messages.en.extension_name?.message, extensionEn.name);
  assert.equal(artifacts.messages.zh_CN.extension_name?.message, extensionZh.name);
  assert.equal(artifacts.messages.en.review_home_documentCount?.message, '$COUNT$ documents');
  assert.deepEqual(artifacts.map['extension.popup.prompt.text']?.placeholders, [
    'packageName',
    'extensionId',
    'mcpConfig',
  ]);
});

test('catalog generation rejects missing keys and placeholder drift', () => {
  assert.throws(
    () =>
      buildLocaleArtifacts({
        reviewEn: { title: 'Hello' },
        reviewZh: { heading: '你好' },
        extensionEn,
        extensionZh,
      }),
    /different message keys/,
  );
  assert.throws(
    () =>
      buildLocaleArtifacts({
        reviewEn: { greeting: 'Hello {name}' },
        reviewZh: { greeting: '你好 {person}' },
        extensionEn,
        extensionZh,
      }),
    /mismatched placeholder/,
  );
});
