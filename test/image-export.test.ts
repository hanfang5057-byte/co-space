import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { buildDocumentExport } from '../packages/review-ui/src/document-export.ts';
import { docxParts } from '../packages/review-ui/src/export.ts';
import { imageFixtures } from './support/image-fixtures.ts';

const ref = 'assets/AbCdEf0123456789.png';
const image = imageFixtures['image/png'].bytes;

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

test('every supported image format survives Markdown ZIP and DOCX media bytes intact', async () => {
  const formats = [
    ['image/png', 'png'],
    ['image/jpeg', 'jpg'],
    ['image/gif', 'gif'],
    ['image/webp', 'webp'],
  ] as const;
  for (const [mimeType, extension] of formats) {
    const fixture = imageFixtures[mimeType];
    const reference = `assets/AbCdEf0123456789.${extension}`;
    const bundled = await buildDocumentExport({
      title: 'demo',
      content: `![图](${reference})`,
      format: 'md',
      readImage: async () => ({ bytes: fixture.bytes, mimeType }),
    });
    const zipFiles = unzipSync(bundled.bytes);
    assert.deepEqual(zipFiles[reference], fixture.bytes);
    const docx = docxParts(
      `![图](${reference})\n`,
      new Map([[reference, { bytes: fixture.bytes, mimeType }]]),
    );
    assert.deepEqual(docx[`word/media/image1.${extension}`], fixture.bytes);
  }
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

test('export rejects truncated or MIME-mismatched image bytes before packaging', async () => {
  const png = imageFixtures['image/png'];
  const content = `![]( ${ref} )`.replaceAll(' ', '');
  await assert.rejects(
    () =>
      buildDocumentExport({
        title: 'demo',
        content,
        format: 'md',
        readImage: async () => ({
          bytes: png.bytes.subarray(0, 24),
          mimeType: 'image/png',
        }),
      }),
    (error: unknown) => (error as { code?: string }).code === 'IMAGE_INVALID',
  );
  await assert.rejects(
    () =>
      buildDocumentExport({
        title: 'demo',
        content,
        format: 'docx',
        readImage: async () => ({
          bytes: png.bytes,
          mimeType: 'image/jpeg',
        }),
      }),
    (error: unknown) => (error as { code?: string }).code === 'IMAGE_INVALID',
  );
  await assert.rejects(
    () =>
      buildDocumentExport({
        title: 'demo',
        content,
        format: 'md',
        readImage: async () => ({
          bytes: png.bytes,
          mimeType: 'text/plain',
        }),
      }),
    (error: unknown) => (error as { code?: string }).code === 'IMAGE_INVALID',
  );
});
