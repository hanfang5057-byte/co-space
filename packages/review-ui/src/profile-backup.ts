/** One file the user selected for a browser-profile restore. */
export interface BackupRestoreFile {
  name: string;
  text(): Promise<string>;
}

/** How the selected files should be handed to the host backup surface. */
export type BackupRestorePlan =
  { kind: 'single'; text: string } | { kind: 'parts'; parts: string[]; manifestText?: string };

const invalidBackup = (): never => {
  throw Object.assign(new Error('The selected backup files are invalid.'), {
    code: 'INVALID_INPUT',
  });
};

/**
 * Turn the files from a `<input type="file">` selection into a restore request.
 *
 * Part names carry a zero-padded index, so sorting by name joins them in order.
 * One file is a single backup; several files are parts, optionally accompanied
 * by the manifest the export writes beside them. A manifest is passed through
 * as text so the host can verify every part before writing anything. Two
 * manifests in one selection are ambiguous, so they are refused.
 */
export async function planBackupRestore(
  files: readonly BackupRestoreFile[],
): Promise<BackupRestorePlan> {
  if (files.length === 0) return invalidBackup();
  const ordered = [...files].sort((left, right) => left.name.localeCompare(right.name));
  const manifests = ordered.filter((file) => file.name.toLowerCase().endsWith('.manifest.json'));
  if (manifests.length > 1) return invalidBackup();
  const [manifest] = manifests;
  const parts = ordered.filter((file) => manifest !== file);
  if (!manifest) {
    if (parts.length === 1) return { kind: 'single', text: await parts[0]!.text() };
    return { kind: 'parts', parts: await Promise.all(parts.map((file) => file.text())) };
  }
  if (parts.length === 0) return invalidBackup();
  const [texts, manifestText] = await Promise.all([
    Promise.all(parts.map((file) => file.text())),
    manifest.text(),
  ]);
  return { kind: 'parts', parts: texts, manifestText };
}
