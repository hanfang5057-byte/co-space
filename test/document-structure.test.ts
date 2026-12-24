import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countDocumentWords } from '../packages/review-ui/src/document-stats.ts';
import { extractDocumentOutline } from '../packages/review-ui/src/document-outline.ts';

test('word count counts visible prose, code, headings, and CJK/English words separately', () => {
  const source =
    '# 标题 Title\n\n正文 **加粗** 和 `code`，链接 [示例](https://example.com/a)，图片 ![图片说明](assets/AbCdEf0123456789.png)。\n\n```ts\nconst answer = 42;\n```';
  assert.deepEqual(countDocumentWords(source), { total: 18, han: 13, latin: 5 });
});

test('word count excludes bare-URL text, markup, punctuation, and image alt text', () => {
  assert.deepEqual(
    countDocumentWords('访问 https://example.com/path。\n\n![](assets/AbCdEf0123456789.png)'),
    {
      total: 2,
      han: 2,
      latin: 0,
    },
  );
  assert.deepEqual(countDocumentWords('**粗体** 和 [显示文字](https://example.com) 2026 年'), {
    total: 9,
    han: 8,
    latin: 1,
  });
  assert.deepEqual(countDocumentWords('   \n\n'), { total: 0, han: 0, latin: 0 });
});

test('outline follows heading levels, plain text, offsets, and duplicates', () => {
  const source = '# 总览\n\n引言\n\n## 第一节 **重点**\n\n### 三级\n\n## 第一节 **重点**\n';
  const outline = extractDocumentOutline(source);
  assert.deepEqual(
    outline.map(({ level, text, index }) => ({ level, text, index })),
    [
      { level: 1, text: '总览', index: 0 },
      { level: 2, text: '第一节 重点', index: 1 },
      { level: 3, text: '三级', index: 2 },
      { level: 2, text: '第一节 重点', index: 3 },
    ],
  );
  for (const heading of outline)
    assert.equal(source.slice(heading.from).startsWith('#'), true, heading.text);
  assert.equal(outline[1]?.from, source.indexOf('## 第一节'));
});
