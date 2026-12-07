import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHostApi, type HostApiDispatch } from '../../packages/host-api/src/index.ts';
import { ReviewKernel } from '../../packages/review-core/index.ts';
import { SqliteReviewStorage } from '../../packages/storage-sqlite/src/review-storage.ts';

type TestHostOptions = { home: string } & Omit<Parameters<typeof createHostApi>[0], 'kernel'>;
export function createTestHostApi({ home, ...options }: TestHostOptions): ReturnType<
  typeof createHostApi
> & {
  dispatch: HostApiDispatch;
  kernel: ReviewKernel;
  storage: SqliteReviewStorage;
  close(): void;
} {
  const storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
  const kernel = new ReviewKernel(storage, { createId: randomUUID });
  void kernel.recoverInterruptedSends();
  const api = createHostApi({ ...options, kernel });
  let closed = false;
  return {
    ...api,
    kernel,
    storage,
    close() {
      if (closed) return;
      closed = true;
      storage.close();
    },
  };
}
