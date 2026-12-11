#!/usr/bin/env node
/**
 * Offline entry point for the kernel-state conversion.
 *
 * The conversion itself lives in `@cospace/storage-sqlite` and runs on open;
 * this file only adds the OS profile lock, so an operator can convert a profile
 * while no runtime owns it. Callers that import `migrateReviewKernelState`
 * directly own the lock themselves.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireProfileOwnership } from '../packages/profile/index.ts';
import { migrateReviewKernelState } from '../packages/storage-sqlite/src/kernel-migration.ts';
import { readDataState } from '../packages/storage-sqlite/src/data-state.ts';

export { migrateReviewKernelState };
export type { KernelMigrationResult } from '../packages/storage-sqlite/src/kernel-migration.ts';

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/** Run the conversion under the profile lock, refusing to create a missing profile. */
export function migrateProfile(home: string) {
  if (typeof home !== 'string' || !path.isAbsolute(home))
    fail('INVALID_INPUT', 'Provide an absolute profile path');
  if (!existsSync(path.join(path.resolve(home), 'review.sqlite')))
    fail('DATA_LAYOUT_MISMATCH', 'No review database exists at the selected profile');
  const release = acquireProfileOwnership(home);
  try {
    return migrateReviewKernelState(home);
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2),
    index = args.indexOf('--home');
  const home = index >= 0 ? args[index + 1] : undefined;
  if (!home || !path.isAbsolute(home)) {
    console.error(
      'Usage: node scripts/migrate-review-kernel-state.mts --home <absolute-profile-path> [--plan]',
    );
    process.exitCode = 2;
  } else if (args.includes('--plan')) {
    // Reporting needs no lock and writes nothing, so an operator can inspect a
    // profile that a running DSH still owns.
    console.log(JSON.stringify(readDataState(path.join(path.resolve(home), 'review.sqlite'))));
  } else {
    try {
      console.log(JSON.stringify(migrateProfile(home)));
    } catch (error: unknown) {
      const code =
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        typeof error.code === 'string'
          ? error.code
          : 'INTERNAL_ERROR';
      console.error(`Kernel state migration failed (${code}). Source data was retained.`);
      process.exitCode = 1;
    }
  }
}
