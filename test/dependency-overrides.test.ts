import test from 'node:test';
import assert from 'node:assert/strict';
import { micromark } from 'micromark';
import { math, mathHtml } from 'micromark-extension-math';

test('the patched KaTeX version still renders the Markdown math extension', () => {
  const html = micromark('$x^2$', {
    extensions: [math()],
    htmlExtensions: [mathHtml()],
  });
  assert.match(html, /class="katex"/);
  assert.match(html, /<msup><mi>x<\/mi><mn>2<\/mn><\/msup>/);
});
