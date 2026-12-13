import path from 'node:path';
import { normalizeDocumentContent, ReviewKernel } from '../../packages/review-core/index.ts';
import { SqliteReviewStorage } from '../../packages/storage-sqlite/src/review-storage.ts';
import { SpaceService } from '../../packages/storage-sqlite/src/space-service.ts';
import { kernelToolService } from './kernel-service.ts';

/** Legacy service, kept for tests of historical database formats and errors. */
export { SpaceService };

/** Normalize Markdown the way document creation does. */
export const documentFromMarkdown = (text: string) => normalizeDocumentContent({ content: text });

/**
 * Open a test profile on the current kernel storage.
 *
 * The retired SpaceService/CollaborationStore pair is intentionally not used:
 * tool tests must exercise the same kernel the DSH plugin and Companion drive.
 */
export function createServices(home: string) {
  const storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
  const kernel = new ReviewKernel(storage);
  return {
    space: kernelToolService(kernel),
    kernel,
    close() {
      storage.close();
    },
  };
}
