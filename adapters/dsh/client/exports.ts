/** Export one CoSpace document through the host's file sink. */
import { decodeAssetBase64 } from '../../../packages/adapter-contract/src/index.ts';
import { buildDocumentExport } from '../../../packages/review-ui/src/document-export.ts';
import type { SpaceExportFile } from '../../../packages/review-ui/src/export.ts';
interface ExportAdapter {
  reviewApi: {
    request(method: string, args: Record<string, unknown>): Promise<unknown>;
  };
  files?: { saveExport?(file: SpaceExportFile): Promise<boolean | void> };
}

/**
 * Read and save one document as a file.
 * @param {object} adapter - host adapter with a request sink and a file sink.
 * @param {string} docId - document to export.
 * @param {'md'|'docx'} format - file format.
 * @returns {Promise<void>} resolves once the host accepted the file.
 */
export async function exportSpaceDocument(
  adapter: ExportAdapter,
  docId: string,
  format: string,
): Promise<void> {
  if (format !== 'md' && format !== 'docx') throw new Error('Unsupported export format');
  const requested = await adapter?.reviewApi?.request?.('readDocument', { docId });
  const snapshot =
    requested && typeof requested === 'object'
      ? (requested as { title?: unknown; content?: unknown })
      : null;
  if (!snapshot || typeof snapshot.content !== 'string') throw new Error('Document unavailable');
  const file = await buildDocumentExport({
    title: typeof snapshot.title === 'string' ? snapshot.title : docId,
    content: snapshot.content,
    format,
    readImage: async (id) => {
      const raw = await adapter.reviewApi.request('readImageAsset', { id });
      if (!raw || typeof raw !== 'object') return null;
      const asset = raw as { base64?: unknown; mimeType?: unknown };
      if (typeof asset.base64 !== 'string' || typeof asset.mimeType !== 'string') return null;
      const bytes = decodeAssetBase64(asset.base64);
      return bytes ? { bytes, mimeType: asset.mimeType } : null;
    },
  });
  const saved = await adapter?.files?.saveExport?.(file);
  if (saved !== true) throw new Error('Export saving was not accepted');
}
