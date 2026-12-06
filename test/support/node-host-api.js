import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHostApi } from '../../packages/host-api/src/index.js';
import { ReviewKernel } from '../../packages/review-core/index.js';
import { SqliteReviewStorage } from '../../packages/storage-sqlite/src/review-storage.js';

export function createTestHostApi({ home, ...options }) {
  const storage = new SqliteReviewStorage(path.join(home,'review.sqlite'));
  const kernel = new ReviewKernel(storage,{createId:randomUUID});
  void kernel.recoverInterruptedSends();
  const api = createHostApi({ ...options, kernel });
  let closed = false;
  return { ...api, kernel, storage, close() { if (closed) return; closed = true; storage.close(); } };
}
