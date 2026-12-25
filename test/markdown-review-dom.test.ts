import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const entry = [
  "import { renderMarkdown } from './packages/review-ui/src/markdown.ts';",
  'const host = document.getElementById("root");',
  'const cases = [',
  "  { name: 'heading', source: '# Why heading\\n\\nB', expected: 'Why heading', parent: 'H1' },",
  "  { name: 'blockquote', source: '> quoted\\n\\nB', expected: 'quoted', parent: 'BLOCKQUOTE' },",
  "  { name: 'list item', source: '- one\\n- two\\n', expected: 'one', parent: 'LI' },",
  "  { name: 'table cell', source: '| a | b |\\n| --- | --- |\\n| x | y |\\n', expected: 'x', parent: 'TD' },",
  "  { name: 'task item', source: '- [ ] todo\\n- [x] done\\n', expected: 'todo', parent: 'LI' },",
  "  { name: 'link label', source: 'A [label](https://e.test) B', expected: 'label', parent: 'A' },",
  "  { name: 'image paragraph', source: 'A\\n\\n![alt](https://e.test/a.png)\\n\\nB', expected: '![alt](https://e.test/a.png)\\n\\n', parent: 'P' },",
  '];',
  'const normalize = (html) => {',
  '  const box = document.createElement("div");',
  '  box.innerHTML = html;',
  '  box.querySelectorAll("del.space-suggestion-delete").forEach((element) => element.remove());',
  '  box.querySelectorAll("ins.space-suggestion-insert").forEach((element) => element.replaceWith(...element.childNodes));',
  '  box.querySelectorAll("span.space-src").forEach((element) => element.replaceWith(...element.childNodes));',
  '  box.querySelectorAll("*").forEach((element) => {',
  '    for (const attribute of [...element.attributes]) {',
  '      if (attribute.name.startsWith("data-src-") || attribute.name === "data-suggestion-id") element.removeAttribute(attribute.name);',
  '    }',
  '  });',
  '  box.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li").forEach((element) => {',
  '    if (!element.textContent && !element.querySelector("img,hr,input")) element.remove();',
  '  });',
  '  return box.innerHTML.replace(/\\s+/g, " ").trim();',
  '};',
  'const stripDeletedBlocks = (html) => {',
  '  const box = document.createElement("div");',
  '  box.innerHTML = html;',
  '  box.querySelectorAll(".space-suggestion-delete-block").forEach((element) => element.remove());',
  '  return box.innerHTML;',
  '};',
  'const results = { cases: [], equivalence: [], order: false, mixed: null, clicked: null };',
  'for (const [index, item] of cases.entries()) {',
  '  const from = item.source.indexOf(item.expected);',
  '  const id = "dom-" + index;',
  '  const suggestion = { id, status: "pending", order: 0, from, to: from + item.expected.length, expected: item.expected, replacement: "" };',
  '  const html = renderMarkdown(item.source, [suggestion]);',
  '  host.innerHTML = html;',
  '  const marker = host.querySelector("del[data-suggestion-id=" + JSON.stringify(id) + "]");',
  '  const sourceFrom = marker ? Number(marker.getAttribute("data-src-from")) : -1;',
  '  const sourceTo = marker ? Number(marker.getAttribute("data-src-to")) : -1;',
  '  results.cases.push({',
  '    name: item.name,',
  '    found: Boolean(marker),',
  '    parent: marker?.parentElement?.tagName ?? null,',
  '    sourceOk: Boolean(marker) && sourceFrom === from && item.source.slice(sourceFrom, sourceTo).includes(item.expected.trim()),',
  '  });',
  '  const accepted = item.source.slice(0, from) + item.source.slice(from + item.expected.length);',
  '  results.equivalence.push({ name: item.name, equal: normalize(html) === normalize(renderMarkdown(accepted)) });',
  '}',
  'const leafSource = "Gone\\n\\n---\\n\\nKeep\\n";',
  'host.innerHTML = renderMarkdown(leafSource, [{ id: "leaf", status: "pending", order: 0, from: 0, to: 6, expected: "Gone\\n\\n", replacement: "" }]);',
  'const leafMarker = host.querySelector("del[data-suggestion-id=leaf]");',
  'const leafRule = host.querySelector("hr");',
  'results.order = Boolean(leafMarker && leafRule && (leafMarker.compareDocumentPosition(leafRule) & Node.DOCUMENT_POSITION_FOLLOWING));',
  'const mixedSource = "旧词保留\\n\\n整段删除\\n\\n结尾";',
  'const wordFrom = mixedSource.indexOf("旧词"), blockFrom = mixedSource.indexOf("整段删除");',
  'const mixed = [',
  '  { id: "word-replacement", status: "pending", order: 0, from: wordFrom, to: wordFrom + 2, expected: "旧词", replacement: "新词" },',
  '  { id: "block-deletion", status: "pending", order: 1, from: blockFrom, to: blockFrom + 6, expected: "整段删除\\n\\n", replacement: "" },',
  '];',
  'host.innerHTML = renderMarkdown(mixedSource, mixed);',
  'const wordDelete = host.querySelector("del[data-suggestion-id=word-replacement]");',
  'const wordInsert = host.querySelector("ins[data-suggestion-id=word-replacement]");',
  'const blockDelete = host.querySelector("del[data-suggestion-id=block-deletion]");',
  'results.mixed = { deleteText: wordDelete?.textContent ?? null, insertText: wordInsert?.textContent ?? null, blockText: blockDelete?.textContent ?? null };',
  'host.addEventListener("click", (event) => {',
  '  results.clicked = event.target.closest("[data-suggestion-id]")?.getAttribute("data-suggestion-id") ?? null;',
  '});',
  'wordDelete?.dispatchEvent(new MouseEvent("click", { bubbles: true }));',
  'host.innerHTML = renderMarkdown("# Why heading\\n\\nB", []);',
  'results.rejected = { marker: Boolean(host.querySelector("[data-suggestion-id]")), heading: host.querySelector("h1")?.textContent ?? null };',
  'const nestedListSource = "- one\\n- two\\n- three\\n\\nEnd\\n";',
  'const nestedListFrom = nestedListSource.indexOf("- two\\n");',
  'const nestedListExpected = "- two\\n";',
  'const nestedListHtml = renderMarkdown(nestedListSource, [{ id: "nested-list-item", status: "pending", order: 0, from: nestedListFrom, to: nestedListFrom + nestedListExpected.length, expected: nestedListExpected, replacement: "" }]);',
  'host.innerHTML = nestedListHtml;',
  'const nestedListAccepted = nestedListSource.slice(0, nestedListFrom) + nestedListSource.slice(nestedListFrom + nestedListExpected.length);',
  'results.nestedList = {',
  '  lists: host.querySelectorAll("ul").length,',
  '  items: [...host.querySelectorAll("ul > li")].map((element) => ({ text: element.textContent?.trim() ?? "", deleted: element.classList.contains("space-suggestion-delete-block") })),',
  '  equal: normalize(stripDeletedBlocks(nestedListHtml)) === normalize(renderMarkdown(nestedListAccepted)),',
  '};',
  'const nestedTableSource = "| h |\\n| --- |\\n| one |\\n| two |\\n| three |\\n\\nEnd\\n";',
  'const nestedTableFrom = nestedTableSource.indexOf("| two |\\n");',
  'const nestedTableExpected = "| two |\\n";',
  'const nestedTableHtml = renderMarkdown(nestedTableSource, [{ id: "nested-table-row", status: "pending", order: 0, from: nestedTableFrom, to: nestedTableFrom + nestedTableExpected.length, expected: nestedTableExpected, replacement: "" }]);',
  'host.innerHTML = nestedTableHtml;',
  'const nestedTableAccepted = nestedTableSource.slice(0, nestedTableFrom) + nestedTableSource.slice(nestedTableFrom + nestedTableExpected.length);',
  'results.nestedTable = {',
  '  tables: host.querySelectorAll("table").length,',
  '  rows: [...host.querySelectorAll("tbody tr")].map((element) => ({ text: element.textContent?.trim() ?? "", deleted: element.classList.contains("space-suggestion-delete-block") })),',
  '  equal: normalize(stripDeletedBlocks(nestedTableHtml)) === normalize(renderMarkdown(nestedTableAccepted)),',
  '};',
  'window.__reviewDom = results;',
].join('\n');

test(
  'review deletion markers keep their container, order, source range and click target in the DOM',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    await withBrowserPage(entry, async (page) => {
      await until(
        async () => Boolean(await page.evaluate('window.__reviewDom')),
        'review DOM result',
      );
      const result = JSON.parse(
        String(await page.evaluate('JSON.stringify(window.__reviewDom)')),
      ) as {
        cases: Array<{ name: string; found: boolean; parent: string; sourceOk: boolean }>;
        equivalence: Array<{ name: string; equal: boolean }>;
        order: boolean;
        mixed: { deleteText: string; insertText: string; blockText: string };
        clicked: string;
        rejected: { marker: boolean; heading: string };
        nestedList: {
          lists: number;
          items: Array<{ text: string; deleted: boolean }>;
          equal: boolean;
        };
        nestedTable: {
          tables: number;
          rows: Array<{ text: string; deleted: boolean }>;
          equal: boolean;
        };
      };
      for (const item of result.cases) {
        assert.equal(item.found, true, item.name);
        assert.equal(
          item.parent,
          {
            heading: 'H1',
            blockquote: 'BLOCKQUOTE',
            'list item': 'LI',
            'table cell': 'TD',
            'task item': 'LI',
            'link label': 'A',
            'image paragraph': 'P',
          }[item.name],
        );
        assert.equal(item.sourceOk, true, item.name);
      }
      for (const item of result.equivalence) assert.equal(item.equal, true, item.name);
      assert.equal(result.order, true);
      assert.deepEqual(result.mixed, {
        deleteText: '旧词',
        insertText: '新词',
        blockText: '整段删除',
      });
      assert.equal(result.clicked, 'word-replacement');
      assert.deepEqual(result.rejected, { marker: false, heading: 'Why heading' });
      assert.equal(result.nestedList.lists, 1);
      assert.deepEqual(result.nestedList.items, [
        { text: 'one', deleted: false },
        { text: 'two', deleted: true },
        { text: 'three', deleted: false },
      ]);
      assert.equal(result.nestedList.equal, true);
      assert.equal(result.nestedTable.tables, 1);
      assert.deepEqual(result.nestedTable.rows, [
        { text: 'one', deleted: false },
        { text: 'two', deleted: true },
        { text: 'three', deleted: false },
      ]);
      assert.equal(result.nestedTable.equal, true);
    });
  },
);
