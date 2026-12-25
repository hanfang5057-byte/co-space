import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';
import { imageFixtures } from './support/image-fixtures.ts';

const pngBase64 = imageFixtures['image/png'].base64;

const assetHelpers = [
  '  const validateAsset = (key, value) => {',
  '    const asset = decodeStoredImageAsset(value);',
  "    return asset !== null && key === 'asset:' + asset.id;",
  '  };',
  '  const verifyAsset = async (key, value) => {',
  '    const asset = decodeStoredImageAsset(value);',
  "    if (!asset || key !== 'asset:' + asset.id) return false;",
  '    try {',
  '      const bitmap = await createImageBitmap(new Blob([new Uint8Array(asset.data)], { type: asset.mimeType }));',
  '      const valid = bitmap.width > 0 && bitmap.height > 0;',
  '      bitmap.close();',
  '      return valid;',
  '    } catch { return false; }',
  '  };',
].join('\n');

const producerEntry = [
  "import { IndexedDbReviewStorage } from './packages/storage-indexeddb/index.ts';",
  "import { ReviewKernel } from './packages/review-core/index.ts';",
  "import { dispatchReviewApi } from './packages/host-api/src/review-api.ts';",
  "import { decodeStoredImageAsset } from './packages/adapter-contract/src/index.ts';",
  "import { buildDocumentExport } from './packages/review-ui/src/document-export.ts';",
  "import { unzipSync } from 'fflate';",
  'window.__imageProducer = async () => {',
  `  const PNG_B64 = ${JSON.stringify(pngBase64)};`,
  assetHelpers,
  '  const storage = new IndexedDbReviewStorage({ validateAsset, verifyAsset });',
  '  const kernel = new ReviewKernel(storage);',
  "  const doc = await kernel.createDocument({ content: '# Images', operationId: 'create-image-browser' });",
  "  const saved = await dispatchReviewApi(kernel, 'saveImageAsset', { docId: doc.id, name: 'profile.png', dataBase64: PNG_B64 }, { assets: storage.assets });",
  '  const content = `# Images\\n\\n![发布流程](${saved.ref})`;',
  "  await dispatchReviewApi(kernel, 'updateDocument', { docId: doc.id, baseVersion: doc.version, content, operationId: 'edit-image-browser' });",
  '  const readImage = async (id) => {',
  '    const asset = decodeStoredImageAsset(await storage.assets.getAsset(id));',
  '    return asset ? { bytes: asset.data, mimeType: asset.mimeType } : null;',
  '  };',
  "  const md = await buildDocumentExport({ title: 'Images', content, format: 'md', readImage });",
  "  const docx = await buildDocumentExport({ title: 'Images', content, format: 'docx', readImage });",
  '  const expected = Uint8Array.from(atob(PNG_B64), (char) => char.charCodeAt(0));',
  '  const equalBytes = (left, right) => left && right && left.length === right.length && left.every((value, index) => value === right[index]);',
  '  const mdEqual = equalBytes(unzipSync(md.bytes)[saved.ref], expected);',
  "  const docxMedia = Object.entries(unzipSync(docx.bytes)).find(([name]) => name.startsWith('word/media/'))?.[1];",
  '  const docxEqual = equalBytes(docxMedia, expected);',
  '  const backup = await storage.exportBackupText();',
  '  const chunks = await storage.exportBackupChunks(1024);',
  '  const corrupted = JSON.parse(backup);',
  '  const assetRow = corrupted.stores.meta.find((row) => row.key.startsWith("asset:"));',
  '  assetRow.value = { ...assetRow.value, mimeType: "image/jpeg" };',
  '  let corruptCode = null;',
  '  try { await new IndexedDbReviewStorage({ validateAsset, verifyAsset }).restoreBackupText(JSON.stringify(corrupted)); }',
  '  catch (error) { corruptCode = error?.code ?? "ERROR"; }',
  '  return { ref: saved.ref, imageId: saved.id, docId: doc.id, mdEqual, docxEqual, corruptCode, backup, parts: chunks.parts, manifest: chunks.manifest, partCount: chunks.parts.length };',
  '};',
].join('\n');

function restoreEntry(input: {
  mode: 'single' | 'chunks';
  backup: string;
  parts: string[];
  manifest: unknown;
  docId: string;
  imageId: string;
  ref: string;
  pngBase64: string;
}): string {
  return [
    "import { IndexedDbReviewStorage } from './packages/storage-indexeddb/index.ts';",
    "import { ReviewKernel } from './packages/review-core/index.ts';",
    "import { decodeStoredImageAsset } from './packages/adapter-contract/src/index.ts';",
    'window.__imageRestore = async () => {',
    assetHelpers,
    `  const MODE = ${JSON.stringify(input.mode)};`,
    `  const BACKUP = ${JSON.stringify(input.backup)};`,
    `  const PARTS = ${JSON.stringify(input.parts)};`,
    `  const MANIFEST = ${JSON.stringify(input.manifest)};`,
    `  const DOC_ID = ${JSON.stringify(input.docId)};`,
    `  const IMAGE_ID = ${JSON.stringify(input.imageId)};`,
    `  const REF = ${JSON.stringify(input.ref)};`,
    `  const PNG_B64 = ${JSON.stringify(input.pngBase64)};`,
    '  const storage = new IndexedDbReviewStorage({ validateAsset, verifyAsset });',
    "  if (MODE === 'single') await storage.restoreBackupText(BACKUP);",
    '  else await storage.restoreBackupParts(PARTS, MANIFEST);',
    '  const kernel = new ReviewKernel(storage);',
    '  const doc = await kernel.readReviewDocument(DOC_ID);',
    '  const image = decodeStoredImageAsset(await storage.assets.getAsset(IMAGE_ID));',
    '  const expected = Uint8Array.from(atob(PNG_B64), (char) => char.charCodeAt(0));',
    '  const equalBytes = (left, right) => left && right && left.length === right.length && left.every((value, index) => value === right[index]);',
    '  return { content: Boolean(doc && doc.content.includes(REF)), bytes: equalBytes(image?.data, expected) };',
    '};',
  ].join('\n');
}

test(
  'real Chromium IndexedDB image profile exports, restores single/chunked backups and rejects corruption',
  { skip: chromeBinary ? false : 'Chrome unavailable', timeout: 120_000 },
  async () => {
    let produced:
      | {
          ref: string;
          imageId: string;
          docId: string;
          mdEqual: boolean;
          docxEqual: boolean;
          corruptCode: string | null;
          backup: string;
          parts: string[];
          manifest: unknown;
          partCount: number;
        }
      | undefined;
    await withBrowserPage(producerEntry, async (page) => {
      await until(
        () => page.evaluate('typeof window.__imageProducer === "function"'),
        'The IndexedDB image producer did not load',
      );
      produced = (await page.evaluate('window.__imageProducer()')) as typeof produced;
    });
    assert.ok(produced);
    assert.match(produced.ref, /^assets\/[0-9A-Za-z]{16}\.png$/);
    assert.equal(produced.mdEqual, true);
    assert.equal(produced.docxEqual, true);
    assert.equal(produced.corruptCode, 'INVALID_INPUT');
    assert.ok(produced.partCount > 1);
    for (const mode of ['single', 'chunks'] as const) {
      const entry = restoreEntry({
        mode,
        backup: produced.backup,
        parts: produced.parts,
        manifest: produced.manifest,
        docId: produced.docId,
        imageId: produced.imageId,
        ref: produced.ref,
        pngBase64,
      });
      await withBrowserPage(entry, async (page) => {
        await until(
          () => page.evaluate('typeof window.__imageRestore === "function"'),
          'The IndexedDB image restore probe did not load',
        );
        const restored = (await page.evaluate('window.__imageRestore()')) as {
          content: boolean;
          bytes: boolean;
        };
        assert.deepEqual(restored, { content: true, bytes: true });
      });
    }
  },
);
