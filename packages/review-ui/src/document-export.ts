/** Assemble user-facing export files while resolving managed image assets. */
import { parseImageAssetReference } from '@cospace/adapter-contract';
import { createDocx, exportFileName, zipStore } from './export.ts';
import type { ExportImage, SpaceExportFile } from './export.ts';
import { collectImageAssetReferences } from './markdown-images.ts';
import { validateImageBytes } from './image-validation.ts';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

type ExportDocumentFormat = 'md' | 'docx';
interface ExportImageBytes {
  bytes: Uint8Array;
  mimeType: string;
}
type ReadExportImage = (id: string) => Promise<ExportImageBytes | null>;

export async function buildDocumentExport({
  title,
  content,
  format,
  readImage,
}: {
  title: string;
  content: string;
  format: ExportDocumentFormat;
  readImage?: ReadExportImage;
}): Promise<SpaceExportFile> {
  const images = new Map<string, ExportImage>();
  for (const reference of collectImageAssetReferences(content)) {
    const parsed = parseImageAssetReference(reference);
    if (!parsed) continue;
    const asset = readImage ? await readImage(parsed.id) : null;
    if (!asset)
      throw Object.assign(new Error('A referenced image is unavailable'), {
        code: 'IMAGE_MISSING',
        faultDomain: 'core',
      });
    if (asset.mimeType !== parsed.mimeType) {
      throw Object.assign(new Error('The referenced image has an unexpected media type'), {
        code: 'IMAGE_INVALID',
        faultDomain: 'core',
      });
    }
    await validateImageBytes(asset.bytes, parsed.mimeType);
    images.set(reference, asset);
  }
  if (format === 'docx') {
    const bytes = new Uint8Array(await createDocx(content, images).arrayBuffer());
    return { name: exportFileName(title, 'docx'), type: DOCX_MIME, bytes };
  }
  if (images.size === 0)
    return {
      name: exportFileName(title, 'md'),
      type: 'text/markdown;charset=utf-8',
      bytes: new TextEncoder().encode(content),
    };
  const files: Record<string, string | Uint8Array> = {
    [exportFileName(title, 'md')]: content,
  };
  for (const [reference, image] of images) files[reference] = image.bytes;
  return {
    name: exportFileName(title, 'zip'),
    type: 'application/zip',
    bytes: new Uint8Array(await zipStore(files, 'application/zip').arrayBuffer()),
  };
}
