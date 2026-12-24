import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../packages/review-ui/src/markdown.ts';
import { collectImageAssetReferences } from '../packages/review-ui/src/markdown-images.ts';

const one = 'assets/AbCdEf0123456789.png';
const two = 'assets/ZyXwVu9876543210.jpg';

test('managed image references are collected only from rendered image tokens', () => {
  const source = `![一](${one})

普通图片 ![外链](https://example.test/a.png)

\`![代码](${two})\`

[链接](${one})

![二](${two})
![一再次](${one})`;
  assert.deepEqual(collectImageAssetReferences(source), [one, two]);
});

test('review rendering swaps managed images to object URLs and never leaks raw asset paths', () => {
  const source = `![流程](${one})`;
  const mapped = renderMarkdown(source, [], undefined, { [one]: 'blob:test-image' });
  assert.match(mapped, /<img src="blob:test-image" alt="流程">/);
  const missing = renderMarkdown(source, [], undefined, {});
  assert.match(missing, /class="space-image-placeholder"/);
  assert.doesNotMatch(missing, /src="assets\//);
  assert.match(missing, /流程/);
});
