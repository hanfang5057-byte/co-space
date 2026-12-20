/** Verify the downloaded extension ZIP matches the acceptance digest from the same run. */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Return the archive digest only when it is a non-empty file matching the acceptance digest. */
export function verifyAcceptedExtension(archivePath: string, expectedDigest: string): string {
  if (!/^[a-f0-9]{64}$/u.test(expectedDigest))
    throw new Error('acceptance digest is missing or malformed');
  let info;
  try {
    info = statSync(archivePath);
  } catch {
    throw new Error('accepted extension archive is missing');
  }
  if (!info.isFile() || info.size === 0)
    throw new Error('accepted extension archive is missing or empty');
  const actual = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
  if (actual !== expectedDigest)
    throw new Error('accepted extension archive does not match acceptance digest');
  return actual;
}

function main() {
  const [archivePath, expectedDigest] = process.argv.slice(2);
  if (!archivePath || !expectedDigest || process.argv.length !== 4) {
    console.error('usage: node scripts/verify-accepted-extension.mts <archive> <sha256>');
    process.exitCode = 2;
    return;
  }
  try {
    const digest = verifyAcceptedExtension(archivePath, expectedDigest);
    console.log(`extension-artifact: verified ${digest}`);
  } catch (error) {
    console.error(
      `extension-artifact: ${error instanceof Error ? error.message : 'invalid artifact'}`,
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
