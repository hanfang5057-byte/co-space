import path from 'node:path';
import { normalizeDocumentContent, ReviewKernel } from '../../packages/review-core/index.ts';
import { ReviewChangeFeed } from '../../packages/transport-http/change-feed.ts';
import { SqliteReviewStorage } from '../../packages/storage-sqlite/src/review-storage.ts';
import { SpaceService } from '../../packages/storage-sqlite/src/space-service.ts';
import { createKernelReviewToolService } from '../../packages/transport-mcp/kernel-service.ts';

/**
 * Legacy service, kept only for historical database formats, migrations and
 * compatibility failures. Business behavior belongs on `createServices`.
 *
 * Remaining direct consumers and their purposes:
 * - migrate-data / collaboration-migration: offline imports of retired schemas
 * - sqlite-schema-migration / kernel-state-autoupgrade /
 *   review-kernel-state-migration: historical schema and state conversion
 * - markdown-review: unmarked and version-one database rejection/conversion
 * - diagnostics: legacy migration/backup events and SQLite busy error mapping
 * - host: rejection of an unmarked or unsupported review database
 */
export { SpaceService };

/** Normalize Markdown the way document creation does. */
export const documentFromMarkdown = (text: string) => normalizeDocumentContent({ content: text });

/** A committed change as reported by the current SQLite storage adapter. */
export type KernelSpaceChange =
  | {
      type: 'changed';
      cursor: number;
      documentId: string;
      revision?: number;
      kinds: string[];
      deleted?: boolean;
    }
  | { type: 'tree.changed'; cursor: number; treeRevision: number };

/**
 * Open a test profile on the current kernel storage and its bounded change feed.
 *
 * The retired SpaceService/CollaborationStore pair is intentionally not used:
 * business tests must exercise the same kernel the DSH plugin and Companion
 * drive. `SpaceService` remains imported above only for historical fixtures.
 */
export function createServices(
  home: string,
  {
    diagnostics = () => {},
  }: { diagnostics?: (event: string, fields?: Record<string, unknown>) => void } = {},
) {
  const changes = new ReviewChangeFeed();
  const storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'), {
    diagnostics,
    onCommit: (change) => changes.publishKernelChange(change),
  });
  const kernel = new ReviewKernel(storage);
  return {
    space: kernel,
    toolService: createKernelReviewToolService(kernel),
    kernel,
    storage,
    changes,
    subscribeChanges(listener: (event: KernelSpaceChange) => void) {
      return changes.subscribeChanges(listener);
    },
    getChangesAfter(cursor: number) {
      return changes.getChangesAfter(cursor);
    },
    close() {
      storage.close();
    },
  };
}
