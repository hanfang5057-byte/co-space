import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyLink } from '../packages/review-ui/src/markdown-link.ts';
import { renderMarkdown } from '../packages/review-ui/src/markdown.ts';

function withoutReviewAnnotations(html: string) {
  return html
    .replace(/<del\b[^>]*>[\s\S]*?<\/del>/g, '')
    .replace(
      /<ins class="space-suggestion-insert space-suggestion-source-insert"[^>]*>[\s\S]*?<\/ins>/g,
      '',
    )
    .replace(/<ins\b[^>]*>/g, '')
    .replace(/<\/ins>/g, '')
    .replace(/<span class="space-src"[^>]*>/g, '')
    .replace(/<\/span>/g, '')
    .replace(/<(h[1-6]|p|li)>\s*<\/\1>\s*/g, '')
    .replace(/ data-src-(?:from|to)="\d+"/g, '')
    .replace(/ data-suggestion-id="[^"]*"/g, '');
}

test('Markdown renders tables, code and annotated source ranges', () => {
  const source =
    '# 标题\n\n| 名称 | 状态 |\n| --- | :---: |\n| 引擎 | 完成 |\n\n```js\nconst answer = 42;\n```\n\n> 引用中的文字\n';
  const html = renderMarkdown(source);
  assert.match(html, /<div class="milkdown-table-block space-table-wrap"><table>/);
  assert.match(
    html,
    /<th><span class="space-src" data-src-from="\d+" data-src-to="\d+">名称<\/span><\/th>/,
  );
  assert.match(
    html,
    /<pre class="space-code-block"><code class="language-js space-src"><span class="space-src" data-src-from="\d+" data-src-to="\d+">const answer = 42;/,
  );
  assert.match(
    html,
    /<blockquote>\s*<p><span class="space-src"[^>]*>引用中的文字<\/span><\/p>\s*<\/blockquote>/,
  );
  const heading = html.match(
    /<h1><span class="space-src" data-src-from="(\d+)" data-src-to="(\d+)">标题<\/span><\/h1>/,
  );
  assert.ok(heading);
  assert.equal(source.slice(Number(heading[1]), Number(heading[2])), '标题');
});

test('Markdown escapes raw HTML and maps escaped/entity text back to source', () => {
  const source = '普通 &copy; \\*不是斜体\\* 与 <b>标签</b>。\n';
  const html = renderMarkdown(source);
  assert.doesNotMatch(html, /<b>标签<\/b>/);
  assert.match(html, /&lt;b&gt;标签&lt;\/b&gt;/);
  const spans = [...html.matchAll(/data-src-from="(\d+)" data-src-to="(\d+)"/g)].map((match) => [
    Number(match[1]),
    Number(match[2]),
  ]);
  assert.ok(spans.some(([from, to]) => source.slice(from, to) === '&copy;'));
  assert.ok(spans.some(([from, to]) => source.slice(from, to) === '\\*'));

  const nestedLink = '[a [b]](https://example.test/path_(one)) and b';
  const nestedHtml = renderMarkdown(nestedLink);
  const ranges = [
    ...nestedHtml.matchAll(/data-src-from="(\d+)" data-src-to="(\d+)">([^<]*)<\/span>/g),
  ];
  assert.ok(
    ranges.some((match) => nestedLink.slice(Number(match[1]), Number(match[2])) === 'a [b]'),
  );
  assert.ok(
    ranges.some((match) => nestedLink.slice(Number(match[1]), Number(match[2])) === ' and b'),
  );
});

test('Markdown preserves editor line breaks while escaping other raw HTML', () => {
  const html = renderMarkdown('第一行\n\n<br />\n\n第二行\n\n<b>原始 HTML</b>');
  assert.match(html, /<p><span class="space-src"[^>]*>第一行<\/span><\/p>/);
  assert.match(html, /<p><br><\/p>/);
  assert.match(html, /<p><span class="space-src"[^>]*>第二行<\/span><\/p>/);
  assert.match(html, /&lt;b&gt;原始 HTML&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>原始 HTML<\/b>/);
});

test('Markdown renders GFM task-list markers and bare URL autolinks', () => {
  const source = '- [x] 已完成\n- [ ] 待办\n\n裸链接 https://example.com/path\n';
  const html = renderMarkdown(source);

  assert.match(
    html,
    /<li class="task-list-item"><input class="space-task-checkbox" type="checkbox" disabled checked>/,
  );
  assert.match(
    html,
    /<li class="task-list-item"><input class="space-task-checkbox" type="checkbox" disabled>/,
  );
  assert.doesNotMatch(html, /\[[ xX]\] (?:已完成|待办)/);
  assert.match(
    html,
    /<a href="https:\/\/example\.com\/path"><span class="space-src" data-src-from="\d+" data-src-to="\d+">https:\/\/example\.com\/path<\/span><\/a>/,
  );
  assert.match(html, /data-src-from="\d+" data-src-to="\d+">https:\/\/example\.com\/path<\/span>/);
});

test('suggestions whose ranges include Markdown structure attach to block tokens', () => {
  const listSource = '- old\n- keep\n';
  const listHtml = renderMarkdown(listSource, [
    {
      id: 'list-replace',
      status: 'pending',
      order: 0,
      from: 0,
      to: 6,
      expected: '- old\n',
      replacement: '- new\n',
    },
  ]);
  assert.match(listHtml, /<li><del[^>]*>- old\n<\/del><ins[^>]*>new<\/ins><\/li>/);

  const tableSource = '| a | b |\n|---|---|\n| x | y |\n';
  const rowStart = tableSource.indexOf('| x | y |');
  const tableHtml = renderMarkdown(tableSource, [
    {
      id: 'row-replace',
      status: 'pending',
      order: 0,
      from: rowStart,
      to: rowStart + '| x | y |\n'.length,
      expected: '| x | y |\n',
      replacement: '| p | q |\n',
    },
  ]);
  assert.match(tableHtml, /<td><del[^>]*>\| x \| y \|\n<\/del><ins[^>]*>p<\/ins><\/td>/);
  assert.match(tableHtml, /<td><ins[^>]*>q<\/ins><\/td>/);
});

test('replacement text inside an existing list item does not create a second list item', () => {
  const source = '- 内容：写入简短验证文字\n- 后续：按轮次提交建议并逐条核验状态\n';
  const expected = '内容：写入简短验证文字';
  const from = source.indexOf(expected);
  const html = renderMarkdown(source, [
    {
      id: 'list-item-replacement',
      status: 'pending',
      order: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '- 内容：写入可核验的简短验证文字',
    },
  ]);

  assert.match(
    html,
    /<li><del[^>]*>内容：写入简短验证文字<\/del><ins[^>]*>内容：写入可核验的简短验证文字<\/ins><\/li>/,
  );
  assert.equal((html.match(/<li>/g) || []).length, 2);
});

test('a table-row insertion at the next heading boundary stays inside the table', () => {
  const source =
    '| 维度 | 传统 AI 对话 | WorkBuddy |\n| --- | --- | --- |\n| 交互方式 | 只能对话、给建议 | 实际执行任务 |\n\n## 四、工作界面速览\n';
  const from = source.indexOf('## 四、工作界面速览');
  const html = renderMarkdown(source, [
    {
      id: 'insert-process-row',
      status: 'pending',
      order: 0,
      from,
      to: from,
      expected: '',
      replacement: '| 过程干预 | 只能重新提问、从头再来 | 可在关键节点确认方向、调整做法 |\n',
    },
  ]);

  const row = html.indexOf('<tr class="space-suggestion-insert-row">');
  const tableClose = html.indexOf('</table></div>', row);
  const heading = html.indexOf('<h2><span class="space-src"');
  assert.ok(row >= 0, html);
  assert.ok(tableClose > row, html);
  assert.ok(heading > tableClose, html);
  assert.doesNotMatch(html, /<h2[^>]*>[\s\S]*?过程干预/);
  assert.match(html, /<tr class="space-suggestion-insert-row"><td><ins[^>]*>过程干预<\/ins><\/td>/);
});

test('table-row placement uses projected offsets after an earlier replacement shifts the source', () => {
  const source = 'Intro.\n\n| 名称 | 状态 |\n| --- | --- |\n| 引擎 | 完成 |\n\n## Next\n';
  const tableInsertionAt = source.indexOf('## Next');
  const html = renderMarkdown(source, [
    {
      id: 'expand-intro',
      status: 'pending',
      order: 0,
      from: 0,
      to: 'Intro.'.length,
      expected: 'Intro.',
      replacement: 'A much longer introduction.',
    },
    {
      id: 'append-table-row',
      status: 'pending',
      order: 0,
      from: tableInsertionAt,
      to: tableInsertionAt,
      expected: '',
      replacement: '| More | Ready |\n',
    },
  ]);

  const row = html.indexOf('<tr class="space-suggestion-insert-row">');
  const tableClose = html.indexOf('</table></div>', row);
  const heading = html.indexOf('<h2><span class="space-src"');
  assert.ok(row >= 0, html);
  assert.ok(tableClose > row, html);
  assert.ok(heading > tableClose, html);
  assert.match(
    html,
    new RegExp(`data-src-from="${tableInsertionAt}" data-src-to="${tableInsertionAt}"`),
  );
  assert.match(
    html,
    /<ins class="space-suggestion-insert"[^>]*>A much longer introduction\.<\/ins>/,
  );
});

test('a standalone ordered-list marker keeps its suggested text in the same item', () => {
  const source = '4. 查看结果：产物、变更和预览在结果区逐项核对；可继续追问或并行开新任务。\n';
  const html = renderMarkdown(source, [
    {
      id: 'fifth-step',
      status: 'pending',
      order: 0,
      from: source.length,
      to: source.length,
      expected: '',
      replacement:
        '5.\n继续迭代：结果不符合预期时，直接指出要改的地方，让它在同一任务里继续修改，不必从头重做。\n',
    },
  ]);

  assert.match(
    html,
    /<ol start="4">\s*<li>[\s\S]*<\/li>\s*<li><ins class="space-suggestion-insert"[^>]*>继续迭代：结果不符合预期时，直接指出要改的地方，让它在同一任务里继续修改，不必从头重做。<\/ins><\/li>\s*<\/ol>/,
  );
  assert.doesNotMatch(html, /<li><\/li><\/ol><p><ins[^>]*>继续迭代/);
  assert.equal(
    withoutReviewAnnotations(html),
    withoutReviewAnnotations(
      renderMarkdown(
        source +
          '5.\n继续迭代：结果不符合预期时，直接指出要改的地方，让它在同一任务里继续修改，不必从头重做。\n',
      ),
    ),
  );
});

test('a bullet insertion directly after an ordered-list item continues its numbering', () => {
  const source = '4. 完成上一步。\n5.\n';
  const html = renderMarkdown(source, [
    {
      id: 'continue-ordered-list',
      status: 'pending',
      order: 0,
      from: source.length,
      to: source.length,
      expected: '',
      replacement: '- 继续迭代：结果不符合预期时，直接指出要改的地方。\n',
    },
  ]);

  assert.match(
    html,
    /<ol start="4">[\s\S]*<li><ins class="space-suggestion-insert"[^>]*>继续迭代：结果不符合预期时，直接指出要改的地方。<\/ins><\/li>\s*<\/ol>/,
  );
  assert.doesNotMatch(html, /<ul>/);
  const acceptedHtml = renderMarkdown(
    source + '- 继续迭代：结果不符合预期时，直接指出要改的地方。\n',
  );
  assert.match(
    acceptedHtml,
    /<ol start="4">[\s\S]*<li><span class="space-src"[^>]*>继续迭代：结果不符合预期时，直接指出要改的地方。<\/span><\/li>\s*<\/ol>/,
  );
  assert.doesNotMatch(acceptedHtml, /<ul>/);
});

test('pure block deletions remain visible as struck-through Markdown blocks', () => {
  const source = '# Intro\n\n## Why heading\n\n## Next\n';
  const expected = '## Why heading\n\n';
  const from = source.indexOf(expected);
  const html = renderMarkdown(source, [
    {
      id: 'delete-heading',
      status: 'pending',
      order: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '',
    },
  ]);

  assert.match(
    html,
    /<h2><del class="space-src space-suggestion-delete" data-src-from="\d+" data-src-to="\d+" data-suggestion-id="delete-heading">Why heading<\/del><\/h2>/,
  );
  assert.ok(html.indexOf('Why heading') < html.indexOf('<h2><span class="space-src"'));
  const deletedText = html.match(
    /<del[^>]*data-src-from="(\d+)" data-src-to="(\d+)"[^>]*>Why heading<\/del>/,
  );
  assert.ok(deletedText);
  assert.equal(source.slice(Number(deletedText[1]), Number(deletedText[2])), 'Why heading');
  const accepted = source.slice(0, from) + source.slice(from + expected.length);
  assert.equal(withoutReviewAnnotations(html), withoutReviewAnnotations(renderMarkdown(accepted)));
});

test('a deleted paragraph remains visible in the review preview', () => {
  const source =
    '三步审阅流程：查看建议并逐条决定。\n\n升级注意：升级前先备份，保留旧版本。\n\n## 五、架构与数据安全\n\n- 内容\n';
  const expected = '升级注意：升级前先备份，保留旧版本。\n\n';
  const from = source.indexOf(expected);
  const html = renderMarkdown(source, [
    {
      id: 'delete-paragraph',
      status: 'pending',
      order: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '',
    },
  ]);

  assert.match(
    html,
    /<p><del class="space-src space-suggestion-delete" data-src-from="\d+" data-src-to="\d+" data-suggestion-id="delete-paragraph">升级注意：升级前先备份，保留旧版本。<\/del><\/p>/,
  );
  assert.ok(html.indexOf('升级注意') < html.indexOf('<h2><span class="space-src"'));
  const deletedText = html.match(
    /<del[^>]*data-src-from="(\d+)" data-src-to="(\d+)"[^>]*>升级注意：升级前先备份，保留旧版本。<\/del>/,
  );
  assert.ok(deletedText);
  assert.equal(source.slice(Number(deletedText[1]), Number(deletedText[2])), expected.trim());
  const accepted = source.slice(0, from) + source.slice(from + expected.length);
  assert.equal(withoutReviewAnnotations(html), withoutReviewAnnotations(renderMarkdown(accepted)));
});

test('a deleted paragraph keeps its own block instead of merging into the next paragraph', () => {
  const source = '前文。\n\n升级注意：升级前先备份，保留旧版本。\n\n后文。\n';
  const expected = '升级注意：升级前先备份，保留旧版本。\n\n';
  const from = source.indexOf(expected);
  const html = renderMarkdown(source, [
    {
      id: 'delete-middle-paragraph',
      status: 'pending',
      order: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '',
    },
  ]);

  assert.match(
    html,
    /<p><del class="space-src space-suggestion-delete" data-src-from="\d+" data-src-to="\d+" data-suggestion-id="delete-middle-paragraph">升级注意：升级前先备份，保留旧版本。<\/del><\/p>\s*<p><span class="space-src"[^>]*>后文。<\/span><\/p>/,
  );
  const accepted = source.slice(0, from) + source.slice(from + expected.length);
  assert.equal(withoutReviewAnnotations(html), withoutReviewAnnotations(renderMarkdown(accepted)));
});

test('a deletion whose text was the only anchor in a block still renders its marker', () => {
  const cases = [
    {
      name: 'heading text',
      source: '# Why heading\n\nB',
      expected: 'Why heading',
      pattern: /^<h1><del[^>]*ID[^>]*>Why heading<\/del><\/h1>/,
    },
    {
      name: 'blockquote text',
      source: '> quoted\n\nB',
      expected: 'quoted',
      pattern: /^<blockquote><del[^>]*ID[^>]*>quoted<\/del><\/blockquote>/,
    },
    {
      name: 'list item text',
      source: '- one\n- two\n',
      expected: 'one',
      pattern: /^<ul>\s*<li><del[^>]*ID[^>]*>one<\/del><\/li>\s*<li>/,
    },
    {
      name: 'table cell text',
      source: '| a | b |\n| --- | --- |\n| x | y |\n',
      expected: 'x',
      pattern: /<td><del[^>]*ID[^>]*>x<\/del><\/td>\s*<td>/,
    },
    {
      name: 'task item text',
      source: '- [ ] todo\n- [x] done\n',
      expected: 'todo',
      pattern: /^<ul>\s*<li><span[^>]*>\[ \]<\/span><del[^>]*ID[^>]*>todo<\/del><\/li>\s*<li/,
    },
    {
      name: 'link label',
      source: 'A [label](https://e.test) B',
      expected: 'label',
      pattern:
        /<a href="https:\/\/e\.test"><del[^>]*ID[^>]*>label<\/del><\/a><span[^>]*> B<\/span>/,
    },
    {
      name: 'image paragraph',
      source: 'A\n\n![alt](https://e.test/a.png)\n\nB',
      expected: '![alt](https://e.test/a.png)\n\n',
      pattern: /<p><del[^>]*ID[^>]*><img[^>]*alt="alt"><\/del><\/p>/,
    },
  ];
  for (const [index, item] of cases.entries()) {
    const from = item.source.indexOf(item.expected);
    assert.ok(from >= 0, item.name);
    const id = `missing-anchor-${index}`;
    const html = renderMarkdown(item.source, [
      {
        id,
        status: 'pending',
        order: 0,
        from,
        to: from + item.expected.length,
        expected: item.expected,
        replacement: '',
      },
    ]);
    assert.ok(html.includes(`data-suggestion-id="${id}"`), item.name);
    assert.match(html, /space-suggestion-delete/, item.name);
    assert.match(
      html,
      new RegExp(item.pattern.source.replace('ID', `data-suggestion-id="${id}"`)),
      item.name,
    );
    const range = html.match(
      new RegExp(
        `<del[^>]*data-src-from="(\\d+)" data-src-to="(\\d+)"[^>]*data-suggestion-id="${id}"`,
      ),
    );
    assert.ok(range, item.name);
    assert.ok(
      item.source.slice(Number(range[1]), Number(range[2])).includes(item.expected.trim()),
      item.name,
    );
    const accepted = item.source.slice(0, from) + item.source.slice(from + item.expected.length);
    assert.equal(
      withoutReviewAnnotations(html),
      withoutReviewAnnotations(renderMarkdown(accepted)),
      item.name,
    );
  }
});

test('a fallback deletion does not suppress another suggestion rendered in the same pass', () => {
  const source = '旧词保留\n\n整段删除\n\n结尾';
  const wordFrom = source.indexOf('旧词');
  const blockFrom = source.indexOf('整段删除');
  const html = renderMarkdown(source, [
    {
      id: 'word-replacement',
      status: 'pending',
      order: 0,
      from: wordFrom,
      to: wordFrom + 2,
      expected: '旧词',
      replacement: '新词',
    },
    {
      id: 'block-deletion',
      status: 'pending',
      order: 1,
      from: blockFrom,
      to: blockFrom + '整段删除\n\n'.length,
      expected: '整段删除\n\n',
      replacement: '',
    },
  ]);

  assert.match(
    html,
    /<del[^>]*data-suggestion-id="word-replacement"[^>]*>旧词<\/del><ins[^>]*data-suggestion-id="word-replacement"[^>]*>新词<\/ins>/,
  );
  assert.match(html, /<p><del[^>]*data-suggestion-id="block-deletion"[^>]*>整段删除<\/del><\/p>/);
  const accepted =
    source.slice(0, wordFrom) +
    '新词' +
    source.slice(wordFrom + 2, blockFrom) +
    source.slice(blockFrom + '整段删除\n\n'.length);
  assert.equal(withoutReviewAnnotations(html), withoutReviewAnnotations(renderMarkdown(accepted)));
});

test('a deleted block before a leaf block stays in source order', () => {
  for (const source of ['Gone\n\n---\n\nKeep\n', 'Gone\n\n```js\nconst x = 1;\n```\n\nKeep\n']) {
    const expected = 'Gone\n\n';
    const html = renderMarkdown(source, [
      {
        id: 'before-leaf',
        status: 'pending',
        order: 0,
        from: 0,
        to: expected.length,
        expected,
        replacement: '',
      },
    ]);
    assert.ok(
      html.indexOf('Gone') < html.indexOf('<hr>') || html.indexOf('Gone') < html.indexOf('<pre'),
      source,
    );
    assert.match(html, /<p><del[^>]*>Gone<\/del><\/p>\s*(?:<hr>|<pre)/);
  }
});

test('a deleted list item stays inside the original list between its neighbors', () => {
  const source = '- one\n- two\n- three\n\nEnd\n';
  const expected = '- two\n';
  const from = source.indexOf(expected);
  const html = renderMarkdown(source, [
    {
      id: 'nested-list-item',
      status: 'pending',
      order: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '',
    },
  ]);

  assert.equal((html.match(/<ul>/g) || []).length, 1);
  assert.match(
    html,
    /<li><span[^>]*>one<\/span><\/li>\s*<li class="space-suggestion-delete-block"><del[^>]*data-suggestion-id="nested-list-item"[^>]*>two<\/del><\/li>\s*<li><span[^>]*>three<\/span><\/li>/,
  );
  const marker = html.match(
    /<del[^>]*data-src-from="(\d+)" data-src-to="(\d+)"[^>]*data-suggestion-id="nested-list-item"/,
  );
  assert.ok(marker);
  assert.equal(source.slice(Number(marker[1]), Number(marker[2])), 'two');
  const accepted = source.slice(0, from) + source.slice(from + expected.length);
  const withoutDeletedItem = html.replace(
    /\s*<li[^>]*class="[^"]*space-suggestion-delete-block[^"]*"[^>]*>[\s\S]*?<\/li>/,
    '',
  );
  assert.equal(
    withoutReviewAnnotations(withoutDeletedItem),
    withoutReviewAnnotations(renderMarkdown(accepted)),
  );
});

test('a deleted table row stays inside the original table between its neighbors', () => {
  const source = '| h |\n| --- |\n| one |\n| two |\n| three |\n\nEnd\n';
  const expected = '| two |\n';
  const from = source.indexOf(expected);
  const html = renderMarkdown(source, [
    {
      id: 'nested-table-row',
      status: 'pending',
      order: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '',
    },
  ]);

  assert.equal((html.match(/<table>/g) || []).length, 1);
  assert.match(
    html,
    /<tr>\s*<td><span[^>]*>one<\/span><\/td>\s*<\/tr>\s*<tr class="space-suggestion-delete-block">\s*<td><del[^>]*data-suggestion-id="nested-table-row"[^>]*>two<\/del><\/td>\s*<\/tr>\s*<tr>\s*<td><span[^>]*>three<\/span><\/td>\s*<\/tr>/,
  );
  const marker = html.match(
    /<del[^>]*data-src-from="(\d+)" data-src-to="(\d+)"[^>]*data-suggestion-id="nested-table-row"/,
  );
  assert.ok(marker);
  assert.equal(source.slice(Number(marker[1]), Number(marker[2])), 'two');
  const accepted = source.slice(0, from) + source.slice(from + expected.length);
  const withoutDeletedRow = html.replace(
    /\s*<tr[^>]*class="[^"]*space-suggestion-delete-block[^"]*"[^>]*>[\s\S]*?<\/tr>/,
    '',
  );
  assert.equal(
    withoutReviewAnnotations(withoutDeletedRow),
    withoutReviewAnnotations(renderMarkdown(accepted)),
  );
});

test('a deletion spanning partial and whole blocks stays at its source position', () => {
  const source = '甲段旧尾\n\n中间整段\n\n新段开头乙\n';
  const expected = '旧尾\n\n中间整段\n\n新段';
  const from = source.indexOf(expected);
  const html = renderMarkdown(source, [
    {
      id: 'cross-block',
      status: 'pending',
      order: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '',
    },
  ]);

  assert.ok(html.indexOf('甲段') < html.indexOf('旧尾'));
  assert.ok(html.indexOf('旧尾') < html.indexOf('开头乙'));
  assert.equal((html.match(/<p>/g) || []).length, 1);
  const accepted = source.slice(0, from) + source.slice(from + expected.length);
  assert.equal(withoutReviewAnnotations(html), withoutReviewAnnotations(renderMarkdown(accepted)));
});

test('adjacent block deletions keep their source order', () => {
  const source = 'A\n\nOne\n\nTwo\n\nB\n';
  const one = 'One\n\n';
  const two = 'Two\n\n';
  const oneFrom = source.indexOf(one);
  const twoFrom = source.indexOf(two);
  const html = renderMarkdown(source, [
    {
      id: 'delete-one',
      status: 'pending',
      order: 0,
      from: oneFrom,
      to: oneFrom + one.length,
      expected: one,
      replacement: '',
    },
    {
      id: 'delete-two',
      status: 'pending',
      order: 1,
      from: twoFrom,
      to: twoFrom + two.length,
      expected: two,
      replacement: '',
    },
  ]);

  assert.ok(html.indexOf('One') < html.indexOf('Two'));
  assert.ok(html.indexOf('Two') < html.indexOf('B'));
  const accepted =
    source.slice(0, oneFrom) +
    source.slice(oneFrom + one.length, twoFrom) +
    source.slice(twoFrom + two.length);
  assert.equal(withoutReviewAnnotations(html), withoutReviewAnnotations(renderMarkdown(accepted)));
});

test('a deleted thematic break keeps its marker around the atom', () => {
  const source = 'A\n\n---\n\nB\n';
  const expected = '---\n\n';
  const from = source.indexOf(expected);
  const html = renderMarkdown(source, [
    {
      id: 'delete-rule',
      status: 'pending',
      order: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '',
    },
  ]);
  assert.match(html, /<del[^>]*data-suggestion-id="delete-rule"[^>]*><hr><\/del>/);
  assert.ok(html.indexOf('<del') < html.indexOf('<hr>'));
  const next = html.match(/<span class="space-src"[^>]*>B<\/span>/);
  assert.ok(next?.index !== undefined && html.indexOf('<hr>') < next.index);
});

test('whitespace-only deletions keep a visible marker', () => {
  for (const [source, expected, glyph] of [
    ['A\n\nB', '\n', '↵'],
    ['A B', ' ', '·'],
  ] as const) {
    const from = source.indexOf(expected);
    const html = renderMarkdown(source, [
      {
        id: 'whitespace',
        status: 'pending',
        order: 0,
        from,
        to: from + expected.length,
        expected,
        replacement: '',
      },
    ]);
    assert.match(html, new RegExp(`<del[^>]*data-suggestion-id="whitespace"[^>]*>[^<]*${glyph}`));
  }
});

test('mixed conflicted suggestions keep every suggestion marker', () => {
  const source = '旧词保留\n\n整段删除\n\n结尾';
  const wordFrom = source.indexOf('旧词');
  const blockFrom = source.indexOf('整段删除');
  const html = renderMarkdown(source, [
    {
      id: 'conflicted-word',
      status: 'conflicted',
      order: 0,
      from: wordFrom,
      to: wordFrom + 2,
      expected: '旧词',
      replacement: '新词',
    },
    {
      id: 'pending-block',
      status: 'pending',
      order: 1,
      from: blockFrom,
      to: blockFrom + '整段删除\n\n'.length,
      expected: '整段删除\n\n',
      replacement: '',
    },
  ]);
  assert.match(html, /<del[^>]*data-suggestion-id="conflicted-word"[^>]*>旧词<\/del>/);
  assert.match(html, /<del[^>]*data-suggestion-id="pending-block"[^>]*>整段删除<\/del>/);
});

test('suggestion previews preserve inline Markdown context when ranges include delimiters', () => {
  const source = '普通、**粗体**、删除线';
  const expected = '**粗体**';
  const from = source.indexOf(expected);
  const html = renderMarkdown(source, [
    {
      id: 'bold-replacement',
      status: 'pending',
      order: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '**加粗文本**',
    },
  ]);

  assert.match(
    html,
    /<strong><del class="space-src space-suggestion-delete"[^>]*><strong>粗体<\/strong><\/del><ins class="space-suggestion-insert"[^>]*>加粗文本<\/ins><\/strong>/,
  );
  assert.ok(html.indexOf('加粗文本') < html.indexOf('、删除线'));
  assert.doesNotMatch(html, /<ins[^>]*>\*\*加粗文本\*\*<\/ins>/);
});

test('suggestions retain link context, entity ranges, and UTF-16 emoji offsets', () => {
  const linkSource = '前缀 [DeepSeek](https://example.com) 后缀';
  const linkFrom = linkSource.indexOf('DeepSeek');
  const linkHtml = renderMarkdown(linkSource, [
    {
      id: 'link-label',
      status: 'pending',
      order: 0,
      from: linkFrom,
      to: linkFrom + 8,
      expected: 'DeepSeek',
      replacement: 'Harness',
    },
  ]);
  assert.match(
    linkHtml,
    /<a href="https:\/\/example\.com"><del[^>]*>DeepSeek<\/del><ins[^>]*>Harness<\/ins><\/a>/,
  );
  assert.equal((linkHtml.match(/<a\b/g) || []).length, 1);

  const entitySource = 'A &copy; B';
  const entityFrom = entitySource.indexOf('&copy;');
  const entityHtml = renderMarkdown(entitySource, [
    {
      id: 'entity',
      status: 'pending',
      order: 0,
      from: entityFrom,
      to: entityFrom + 6,
      expected: '&copy;',
      replacement: '©',
    },
  ]);
  assert.match(
    entityHtml,
    /<del[^>]*data-src-from="2" data-src-to="8"[^>]*>©<\/del><ins[^>]*>©<\/ins>/,
  );

  const emojiSource = 'A 😀 B';
  const emojiFrom = emojiSource.indexOf('😀');
  const emojiHtml = renderMarkdown(emojiSource, [
    {
      id: 'emoji',
      status: 'pending',
      order: 0,
      from: emojiFrom,
      to: emojiFrom + 2,
      expected: '😀',
      replacement: '😃',
    },
  ]);
  assert.match(
    emojiHtml,
    /<del[^>]*data-src-from="2" data-src-to="4"[^>]*>😀<\/del><ins[^>]*>😃<\/ins>/,
  );
});

test('insertions at document and block boundaries render inside their Markdown blocks', () => {
  const source = '# 标题\n\n- 项目\n\n段落';
  const startHtml = renderMarkdown(source, [
    {
      id: 'start',
      status: 'pending',
      order: 0,
      from: 0,
      to: 0,
      expected: '',
      replacement: '【文首插入】',
    },
  ]);
  assert.match(
    startHtml,
    /<p><ins[^>]*>【文首插入】<\/ins><span class="space-src" data-src-from="0"[^>]*># 标题<\/span><\/p>/,
  );
  assert.doesNotMatch(startHtml, /<h1>/);

  const listAt = source.indexOf('- 项目');
  const listHtml = renderMarkdown(source, [
    {
      id: 'list-start',
      status: 'pending',
      order: 0,
      from: listAt,
      to: listAt,
      expected: '',
      replacement: '**新增**',
    },
  ]);
  assert.match(
    listHtml,
    /<p><strong><ins[^>]*>新增<\/ins><\/strong><span[^>]*>- 项目<\/span><\/p>/,
  );

  const endHtml = renderMarkdown(source, [
    {
      id: 'end',
      status: 'pending',
      order: 0,
      from: source.length,
      to: source.length,
      expected: '',
      replacement: '【文末插入】',
    },
  ]);
  assert.match(endHtml, /段落<\/span><ins[^>]*>【文末插入】<\/ins><\/p>/);
});

test('pending preview has the same Markdown structure as accepting each replacement', () => {
  const samples = [
    { source: '普通、**粗体**、删除线', expected: '**粗体**', replacement: '**加粗文本**' },
    { source: 'A **word** B', expected: '*', replacement: 'x' },
    { source: 'A &copy; B', expected: '&co', replacement: 'X' },
    {
      source: 'before [old](https://old.example) after',
      expected: '[old](https://old.example)',
      replacement: '[new](https://new.example)',
    },
    {
      source: 'see [site](https://old.example)',
      expected: 'old.example',
      replacement: 'new.example',
    },
    { source: 'A 😀 B', expected: '😀', replacement: '😃' },
    { source: 'A remove me B', expected: 'remove me', replacement: '' },
    { source: 'A `code` B', expected: 'code', replacement: '**literal**' },
    { source: '- old\n- keep\n', expected: '- old\n', replacement: '- new\n' },
    {
      source: '| a | b |\n|---|---|\n| x | y |\n',
      expected: '| x | y |\n',
      replacement: '| p | q |\n',
    },
    { source: '# 标题\n', expected: '', replacement: '【文首插入】' },
  ];

  for (const [index, sample] of samples.entries()) {
    const from = sample.source.indexOf(sample.expected);
    const suggestion = {
      id: `roundtrip-${index}`,
      status: 'pending' as const,
      order: index,
      from,
      to: from + sample.expected.length,
      expected: sample.expected,
      replacement: sample.replacement,
    };
    const accepted =
      sample.source.slice(0, suggestion.from) +
      suggestion.replacement +
      sample.source.slice(suggestion.to);
    const previewHtml = withoutReviewAnnotations(renderMarkdown(sample.source, [suggestion]));
    const acceptedHtml = withoutReviewAnnotations(renderMarkdown(accepted));
    assert.equal(previewHtml, acceptedHtml, `preview mismatch for ${JSON.stringify(sample)}`);
  }
});

test('multiple pending replacements preserve source mapping after projection shifts', () => {
  const source = 'A **one** B and &copy;';
  const first = source.indexOf('**one**');
  const second = source.indexOf('&copy;');
  const suggestions = [
    {
      id: 'one',
      status: 'pending' as const,
      order: 1,
      from: first,
      to: first + 7,
      expected: '**one**',
      replacement: '**longer**',
    },
    {
      id: 'entity',
      status: 'pending' as const,
      order: 2,
      from: second,
      to: second + 6,
      expected: '&copy;',
      replacement: '©',
    },
  ];
  const accepted = source.slice(0, first) + '**longer**' + source.slice(first + 7, second) + '©';
  const previewHtml = renderMarkdown(source, suggestions);
  assert.equal(
    withoutReviewAnnotations(previewHtml),
    withoutReviewAnnotations(renderMarkdown(accepted)),
  );
  const trailing = [
    ...previewHtml.matchAll(
      /<span class="space-src" data-src-from="(\d+)" data-src-to="(\d+)">([^<]*)<\/span>/g,
    ),
  ];
  assert.ok(
    trailing.some(
      (match) => match[3] === ' B and ' && Number(match[1]) === source.indexOf(' B and '),
    ),
  );

  const samePoint = [
    {
      id: 'first',
      status: 'pending' as const,
      order: 1,
      from: 1,
      to: 1,
      expected: '',
      replacement: 'B',
    },
    {
      id: 'second',
      status: 'pending' as const,
      order: 2,
      from: 1,
      to: 1,
      expected: '',
      replacement: 'C',
    },
  ];
  const samePointHtml = renderMarkdown('ab', samePoint);
  assert.equal(
    withoutReviewAnnotations(samePointHtml),
    withoutReviewAnnotations(renderMarkdown('aBCb')),
  );
  assert.ok(
    samePointHtml.indexOf('data-suggestion-id="first"') <
      samePointHtml.indexOf('data-suggestion-id="second"'),
  );
});

test('review does not activate unsupported link protocols', () => {
  for (const href of [
    'data:image/png;base64,AA',
    'javascript:alert(1)',
    'custom:run',
    'vbscript:foo',
  ])
    assert.doesNotMatch(renderMarkdown('[label](' + href + ')'), /<a href=/);
});

test('link policy and review agree without a browser origin', () => {
  for (const href of [
    'https://example.org/a',
    'http://example.org',
    '#anchor',
    'guide.md',
    '../guide.md',
    '/docs/install',
    '//example.org/doc',
    'mailto:a@example.org',
    'tel:123',
  ]) {
    assert.equal(classifyLink(href).kind, 'web');
    assert.ok(renderMarkdown('[label](' + href + ')').includes('href="' + href + '"'));
  }
  for (const href of [
    '',
    'javascript:alert(1)',
    'JaVaScRiPt:run',
    'java\tscript:run',
    'java script:run',
    'data:text/html,1',
    'vbscript:foo',
    'file:///tmp/x',
    'custom:run',
  ])
    assert.equal(classifyLink(href).kind, 'blocked');
  const internal = 'test-resource://document/1';
  assert.ok(
    renderMarkdown('[label](' + internal + ')', [], (href) =>
      href === internal ? '1' : null,
    ).includes('href="' + internal + '"'),
  );
});

test('resource recognition cannot override unsafe schemes or claim ordinary web links', () => {
  const permissive = () => 'document';
  for (const href of [
    'javascript://space/1',
    'java\tscript://space/1',
    'data://space/1',
    'vbscript://space/1',
    'file://space/1',
    'blob://space/1',
    'chrome-extension://space/1',
    'custom:opaque',
  ]) {
    assert.equal(classifyLink(href, permissive).kind, 'blocked');
  }
  for (const href of ['guide.md', '/docs/a', '//example.org/doc', 'https://example.org/'])
    assert.equal(classifyLink(href, permissive).kind, 'web');
  assert.equal(classifyLink('custom://document/id').kind, 'blocked');
  assert.deepEqual(classifyLink('custom://document/id', permissive), {
    kind: 'document',
    href: 'custom://document/id',
    documentId: 'document',
  });
});
