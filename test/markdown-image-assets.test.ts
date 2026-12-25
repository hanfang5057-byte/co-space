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

test('an inline deleted managed image keeps its resolved image and non-empty marker', () => {
  const source = `前文![](${one})后文`;
  const expected = `![](${one})`;
  const from = source.indexOf(expected);
  const suggestion = {
    id: 'inline-image',
    status: 'pending' as const,
    order: 1,
    from,
    to: from + expected.length,
    expected,
    replacement: '',
  };
  const html = renderMarkdown(source, [suggestion], undefined, { [one]: 'blob:inline-image' });

  assert.match(
    html,
    /<del[^>]*data-suggestion-id="inline-image"[^>]*><img src="blob:inline-image" alt=""><\/del>/,
  );
  assert.doesNotMatch(html, /<del[^>]*><\/del>/);
  const missing = renderMarkdown(source, [suggestion], undefined, {});
  assert.match(
    missing,
    /<del[^>]*data-suggestion-id="inline-image"[^>]*><span class="space-image-placeholder"/,
  );
  assert.doesNotMatch(missing, /<del[^>]*><\/del>/);
});

test('a deletion spanning text and a managed image marks the image with its source range', () => {
  const source = `前文![](${one})后文`;
  const expected = `前文![](${one})后`;
  const from = source.indexOf(expected);
  const html = renderMarkdown(
    source,
    [
      {
        id: 'text-and-image',
        status: 'pending',
        order: 1,
        from,
        to: from + expected.length,
        expected,
        replacement: '',
      },
    ],
    undefined,
    { [one]: 'blob:text-and-image' },
  );

  assert.match(
    html,
    /<del[^>]*data-suggestion-id="text-and-image"[^>]*>前文<img src="blob:text-and-image" alt="">后<\/del>/,
  );
  assert.match(html, new RegExp(`data-src-from="${from}" data-src-to="${from + expected.length}"`));
});

test('a conflicted inline image deletion stays a visible source-range diff', () => {
  const source = `前文![](${one})后文`;
  const expected = `![](${one})`;
  const from = source.indexOf(expected);
  const html = renderMarkdown(
    source,
    [
      {
        id: 'conflicted-image',
        status: 'conflicted',
        order: 1,
        from,
        to: from + expected.length,
        expected,
        replacement: '',
      },
    ],
    undefined,
    { [one]: 'blob:conflicted-image' },
  );

  assert.match(
    html,
    /<del[^>]*data-suggestion-id="conflicted-image"[^>]*>!\[\]\(assets\/AbCdEf0123456789\.png\)<\/del>/,
  );
  assert.match(html, new RegExp(`data-src-from="${from}" data-src-to="${from + expected.length}"`));
  assert.doesNotMatch(html, /<del[^>]*><\/del>/);
});

test('a pending inline image deletion stays visible beside a conflicted suggestion', () => {
  const source = `旧词保留 ![](${one})后文`;
  const imageFrom = source.indexOf(`![](${one})`);
  const wordFrom = source.indexOf('旧词');
  const html = renderMarkdown(
    source,
    [
      {
        id: 'mixed-pending-image',
        status: 'pending',
        order: 1,
        from: imageFrom,
        to: imageFrom + `![](${one})`.length,
        expected: `![](${one})`,
        replacement: '',
      },
      {
        id: 'mixed-conflicted-word',
        status: 'conflicted',
        order: 2,
        from: wordFrom,
        to: wordFrom + 2,
        expected: '旧词',
        replacement: '新词',
      },
    ],
    undefined,
    { [one]: 'blob:mixed-inline-image' },
  );

  assert.match(
    html,
    /<del[^>]*data-suggestion-id="mixed-pending-image"[^>]*>!\[\]\(assets\/AbCdEf0123456789\.png\)<\/del>/,
  );
  assert.match(html, /data-suggestion-id="mixed-conflicted-word"/);
  assert.doesNotMatch(html, /<del[^>]*><\/del>/);
});
