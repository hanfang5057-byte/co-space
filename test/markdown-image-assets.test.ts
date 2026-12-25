import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewMarkdownSource, renderMarkdown } from '../packages/review-ui/src/markdown.ts';
import {
  collectImageAssetReferences,
  collectReviewImageAssetReferences,
} from '../packages/review-ui/src/markdown-images.ts';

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

test('pending image suggestions use the same managed-asset resolution as accepted images', () => {
  const accepted = '# 文档\n\n正文';
  const pending = [
    {
      id: 'pending-image',
      status: 'pending' as const,
      from: accepted.length,
      to: accepted.length,
      expected: '',
      replacement: `\n\n![新增](${one})`,
      order: 1,
    },
  ];
  assert.deepEqual(collectImageAssetReferences(accepted), []);
  assert.deepEqual(collectImageAssetReferences(previewMarkdownSource(accepted, pending)), [one]);
  const html = renderMarkdown(accepted, pending, undefined, { [one]: 'blob:pending-image' });
  assert.match(html, /<img src="blob:pending-image" alt="新增">/);
  assert.doesNotMatch(html, /src="assets\//);
});

test('deleted images stay in the review asset set and keep their resolved source and marker', () => {
  const source = `# 文档\n\n删除文字 ![删除](${one})\n\n---\n\n正文`;
  const expected = `删除文字 ![删除](${one})\n\n---\n\n`;
  const from = source.indexOf(expected);
  const suggestion = {
    id: 'delete-image-block',
    status: 'pending' as const,
    order: 1,
    from,
    to: from + expected.length,
    expected,
    replacement: '',
  };
  const preview = previewMarkdownSource(source, [suggestion]);
  assert.deepEqual(collectReviewImageAssetReferences(source, preview), [one]);
  assert.deepEqual(collectReviewImageAssetReferences(`![旧](${one})`, `![新](${two})`), [one, two]);
  const html = renderMarkdown(source, [suggestion], undefined, { [one]: 'blob:deleted-image' });

  assert.match(
    html,
    /<del[^>]*data-suggestion-id="delete-image-block"[^>]*><img src="blob:deleted-image" alt="删除"><\/del>/,
  );
  assert.match(html, /<del[^>]*data-suggestion-id="delete-image-block"[^>]*><hr><\/del>/);
  assert.doesNotMatch(html, /space-image-placeholder/);
  assert.doesNotMatch(html, /src="assets\//);
  assert.match(html, /<p><span class="space-src"[^>]*>正文<\/span><\/p>/);
});
