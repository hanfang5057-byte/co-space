import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { buildDocumentExport } from '../packages/review-ui/src/document-export.ts';
import { docxParts } from '../packages/review-ui/src/export.ts';

function png(width = 1200, height = 600) {
  const bytes = new Uint8Array(32);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

const ref = 'assets/AbCdEf0123456789.png';
const image = png();

test('Markdown export keeps a plain file without images and bundles assets when present', async () => {
  const plain = await buildDocumentExport({
    title: 'demo',
    content: '# 标题\n\n正文',
    format: 'md',
  });
  assert.equal(plain.name, 'demo.md');
  assert.equal(new TextDecoder().decode(plain.bytes), '# 标题\n\n正文');

  const content = `# 标题\n\n![${'图片'}](${ref})\n`;
  const bundled = await buildDocumentExport({
    title: 'demo',
    content,
    format: 'md',
    readImage: async (id) => {
      assert.equal(id, 'AbCdEf0123456789');
      return { bytes: image, mimeType: 'image/png' };
    },
  });
  assert.equal(bundled.name, 'demo.zip');
  assert.equal(bundled.type, 'application/zip');
  const files = unzipSync(bundled.bytes);
  assert.deepEqual(Object.keys(files).sort(), ['assets/AbCdEf0123456789.png', 'demo.md']);
  assert.equal(new TextDecoder().decode(files['demo.md']), content);
  assert.deepEqual(files[ref], image);
});

test('DOCX embeds local images with a page-fit drawing and media relationship', async () => {
  const source = `段落\n\n![流程示意](${ref})\n`;
  const parts = docxParts(source, new Map([[ref, { bytes: image, mimeType: 'image/png' }]]));
  assert.match(parts['word/document.xml'], /<w:drawing>/);
  assert.match(parts['word/document.xml'], /r:embed="rIdImage1"/);
  assert.match(parts['word/document.xml'], /descr="流程示意"/);
  assert.match(parts['word/_rels/document.xml.rels'], /Target="media\/image1.png"/);
  assert.equal(parts['word/media/image1.png']!.length, image.length);
  assert.match(parts['[Content_Types].xml'], /Extension="png" ContentType="image\/png"/);
});

test('export fails instead of silently dropping a missing local image', async () => {
  await assert.rejects(
    () =>
      buildDocumentExport({
        title: 'demo',
        content: `![]( ${ref} )`.replaceAll(' ', ''),
        format: 'md',
      }),
    (error: unknown) => (error as { code?: string }).code === 'IMAGE_MISSING',
  );
  await assert.rejects(
    () =>
      buildDocumentExport({
        title: 'demo',
        content: `![](${ref})`,
        format: 'docx',
        readImage: async () => null,
      }),
    (error: unknown) => (error as { code?: string }).code === 'IMAGE_MISSING',
  );
});
