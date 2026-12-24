import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';
import { imageFixtures } from './support/image-fixtures.ts';

const pngBase64 = imageFixtures['image/png'].base64;

const entry = [
  "import { IndexedDbReviewStorage } from './packages/storage-indexeddb/index.ts';",
  "import { ReviewKernel } from './packages/review-core/index.ts';",
  "import { dispatchReviewApi } from './packages/host-api/src/review-api.ts';",
  "import { decodeStoredImageAsset } from './packages/adapter-contract/src/index.ts';",
  "import { buildDocumentExport } from './packages/review-ui/src/document-export.ts';",
  "import { unzipSync } from 'fflate';",
  'window.__imageBrowserProbe = async () => {',
  `  const PNG_B64 = ${JSON.stringify(pngBase64)};`,
  '  const deleteDb = () => new Promise((resolve, reject) => {',
  "    const request = indexedDB.deleteDatabase('cospace-review-prototype');",
  '    request.onsuccess = () => resolve(true);',
  '    request.onerror = () => reject(request.error);',
  "    request.onblocked = () => reject(new Error('delete blocked'));",
  '  });',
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
  '  const storage = new IndexedDbReviewStorage({ validateAsset, verifyAsset });',
  '  const kernel = new ReviewKernel(storage);',
  "  const doc = await kernel.createDocument({ content: '# Images', operationId: 'create-image-browser' });",
  "  const saved = await dispatchReviewApi(kernel, 'saveImageAsset', { docId: doc.id, name: 'profile.png', dataBase64: PNG_B64 }, { assets: storage.assets });",
  '  const content = `# Images\\n\\n![发布流程](${saved.ref})`;',
  "  await dispatchReviewApi(kernel, 'updateDocument', { docId: doc.id, baseVersion: doc.version, content, operationId: 'edit-image-browser' });",
  '  const decode = decodeStoredImageAsset;',
  '  const readImage = async (id) => {',
  '    const asset = decode(await storage.assets.getAsset(id));',
  '    return asset ? { bytes: asset.data, mimeType: asset.mimeType } : null;',
  '  };',
  "  const md = await buildDocumentExport({ title: 'Images', content, format: 'md', readImage });",
  "  const docx = await buildDocumentExport({ title: 'Images', content, format: 'docx', readImage });",
  '  const mdBytes = unzipSync(md.bytes)[saved.ref];',
  "  const docxMedia = Object.entries(unzipSync(docx.bytes)).find(([name]) => name.startsWith('word/media/'))?.[1];",
  '  const backup = await storage.exportBackupText();',
  '  const chunks = await storage.exportBackupChunks(1024);',
  '  const corrupted = JSON.parse(backup);',
  '  const assetRow = corrupted.stores.meta.find((row) => row.key.startsWith("asset:"));',
  '  assetRow.value = { ...assetRow.value, mimeType: "image/jpeg" };',
  '  let corruptCode = null;',
  '  try { await new IndexedDbReviewStorage({ validateAsset, verifyAsset }).restoreBackupText(JSON.stringify(corrupted)); }',
  '  catch (error) { corruptCode = error?.code ?? "ERROR"; }',
  '  await deleteDb();',
  '  const single = new IndexedDbReviewStorage({ validateAsset, verifyAsset });',
  '  await single.restoreBackupText(backup);',
  '  const singleKernel = new ReviewKernel(single);',
  '  const singleDoc = await singleKernel.readReviewDocument(doc.id);',
  '  const singleImage = decode(await single.assets.getAsset(saved.id));',
  '  await deleteDb();',
  '  const chunked = new IndexedDbReviewStorage({ validateAsset, verifyAsset });',
  '  await chunked.restoreBackupParts(chunks.parts, chunks.manifest);',
  '  const chunkKernel = new ReviewKernel(chunked);',
  '  const chunkDoc = await chunkKernel.readReviewDocument(doc.id);',
  '  const chunkImage = decode(await chunked.assets.getAsset(saved.id));',
  '  const equalBytes = (left, right) => left && right && left.length === right.length && left.every((value, index) => value === right[index]);',
  '  return {',
  '    ref: saved.ref,',
  '    mdEqual: equalBytes(mdBytes, Uint8Array.from(atob(PNG_B64), (char) => char.charCodeAt(0))),',
  '    docxEqual: equalBytes(docxMedia, Uint8Array.from(atob(PNG_B64), (char) => char.charCodeAt(0))),',
  '    corruptCode,',
  '    partCount: chunks.parts.length,',
  '    singleContent: Boolean(singleDoc && singleDoc.content.includes(saved.ref)),',
  '    singleBytes: equalBytes(singleImage?.data, Uint8Array.from(atob(PNG_B64), (char) => char.charCodeAt(0))),',
  '    chunkContent: Boolean(chunkDoc && chunkDoc.content.includes(saved.ref)),',
  '    chunkBytes: equalBytes(chunkImage?.data, Uint8Array.from(atob(PNG_B64), (char) => char.charCodeAt(0))),',
  '  };',
  '};',
].join('\n');

test(
  'real Chromium IndexedDB image profile survives single/chunked restore and exports both formats',
  { skip: chromeBinary ? false : 'Chrome unavailable', timeout: 120_000 },
  async () => {
    await withBrowserPage(entry, async (page) => {
      await until(
        () => page.evaluate('typeof window.__imageBrowserProbe === "function"'),
        'The IndexedDB image probe did not load',
      );
      const result = (await page.evaluate('window.__imageBrowserProbe()')) as {
        ref: string;
        mdEqual: boolean;
        docxEqual: boolean;
        corruptCode: string | null;
        partCount: number;
        singleContent: boolean;
        singleBytes: boolean;
        chunkContent: boolean;
        chunkBytes: boolean;
      };
      assert.match(result.ref, /^assets\/[0-9A-Za-z]{16}\.png$/);
      assert.equal(result.mdEqual, true);
      assert.equal(result.docxEqual, true);
      assert.equal(result.corruptCode, 'INVALID_INPUT');
      assert.ok(result.partCount > 1);
      assert.equal(result.singleContent, true);
      assert.equal(result.singleBytes, true);
      assert.equal(result.chunkContent, true);
      assert.equal(result.chunkBytes, true);
    });
  },
);
