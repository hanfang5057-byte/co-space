import { useEffect, useId, useRef, useState } from 'react';
import { DatabaseBackup } from 'lucide-react';
import { errorText } from './locale.ts';
import { SpaceDialog } from './SpaceDialog.tsx';
import type { SpaceAdapter } from './space-adapter.ts';
import type { Translator } from './locale.ts';

function backupErrorCode(error: unknown): string | null {
  if (error === null || typeof error !== 'object' || !('code' in error)) return null;
  return typeof error.code === 'string' ? error.code : null;
}

function backupErrorDetails(error: unknown): Record<string, unknown> | null {
  if (error === null || typeof error !== 'object' || !('details' in error)) return null;
  const details = error.details;
  return details !== null && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : null;
}

const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

export function SpaceProfileBackupDialog({
  adapter,
  t,
  open,
  onClose,
}: {
  adapter: SpaceAdapter;
  t: Translator;
  open: boolean;
  onClose(): void;
}) {
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [integrity, setIntegrity] = useState<{ documents: number; folders: number } | null>(null);
  const [exported, setExported] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const titleId = useId();
  const maxBytes = 32 * 1024 * 1024;
  const selectedTooLarge = selectedFiles.some((file) => file.size > maxBytes);

  useEffect(() => {
    if (!open) return;
    setExported(false);
    let active = true;
    const load = async () => {
      try {
        const value = await adapter.profileBackup?.integrity?.();
        if (active) setIntegrity(value ?? null);
      } catch {
        if (active) setIntegrity(null);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [open, adapter]);

  const download = (name: string, text: string) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const exportBackup = async () => {
    if (!adapter.profileBackup) return;
    setBusy(true);
    setStatus(t('backup.generating'));
    try {
      const exportParts = adapter.profileBackup.exportParts;
      if (exportParts) {
        const plan = await exportParts.call(adapter.profileBackup);
        const manifest = plan.manifest;
        const files: unknown[] = Array.isArray(manifest.files) ? manifest.files : [];
        for (let index = 0; index < plan.partCount; index += 1) {
          const text = await plan.part(index);
          const named = files[index];
          const name =
            named !== null &&
            typeof named === 'object' &&
            'name' in named &&
            typeof named.name === 'string'
              ? named.name
              : `cospace-browser-backup-part${index + 1}.json`;
          download(name, text);
          setStatus(t('backup.exportedPart', { current: index + 1, total: plan.partCount }));
        }
        const date =
          typeof manifest.exportedAt === 'string'
            ? manifest.exportedAt.slice(0, 10)
            : new Date().toISOString().slice(0, 10);
        download(
          `cospace-browser-backup-${date}.manifest.json`,
          `${JSON.stringify(manifest, null, 2)}\n`,
        );
        setStatus(t('backup.exportedParts', { count: plan.partCount }));
        setExported(true);
        return;
      }
      const backup = await adapter.profileBackup.export();
      download(`cospace-browser-backup-${new Date().toISOString().slice(0, 10)}.json`, backup);
      setStatus(t('backup.exported'));
      setExported(true);
    } catch (error: unknown) {
      const details = backupErrorDetails(error);
      const estimated =
        details && typeof details.estimatedBytes === 'number' ? details.estimatedBytes : null;
      if (backupErrorCode(error) === 'RESULT_TOO_LARGE' && estimated !== null) {
        const history = typeof details?.historyBytes === 'number' ? details.historyBytes : 0;
        setStatus(
          t('backup.tooLargeEstimate', {
            size: megabytes(estimated),
            history: megabytes(history),
          }),
        );
      } else
        setStatus(
          backupErrorCode(error) === 'RESULT_TOO_LARGE'
            ? t('backup.tooLarge')
            : t('backup.exportFailed'),
        );
    } finally {
      setBusy(false);
    }
  };

  const restoreBackup = async () => {
    if (!adapter.profileBackup || selectedFiles.length === 0 || selectedTooLarge) return;
    if (!window.confirm(t('backup.restoreConfirm'))) return;
    setBusy(true);
    setStatus(t('backup.restoring'));
    try {
      // Part names carry a zero-padded index, so a directory selection can be
      // sorted by name and joined in order.
      const ordered = selectedFiles.toSorted((left, right) => left.name.localeCompare(right.name));
      // The export writes one manifest beside the parts. Selecting it with the
      // parts lets the host verify them before writing; a selection without it
      // still restores through the join-and-validate path.
      const manifests = ordered.filter((file) =>
        file.name.toLowerCase().endsWith('.manifest.json'),
      );
      if (manifests.length > 1)
        throw Object.assign(new Error(t('backup.invalid')), { code: 'INVALID_INPUT' });
      const [manifestFile] = manifests;
      const partFiles = ordered.filter((file) => !manifests.includes(file));
      let result: { documents: number; folders: number; preserved?: number };
      if (manifestFile) {
        if (partFiles.length === 0 || !adapter.profileBackup.restoreParts)
          throw Object.assign(new Error(t('backup.invalid')), { code: 'INVALID_INPUT' });
        const [texts, manifestText] = await Promise.all([
          Promise.all(partFiles.map((file) => file.text())),
          manifestFile.text(),
        ]);
        result = await adapter.profileBackup.restoreParts(texts, manifestText);
      } else if (ordered.length === 1) {
        const [file] = ordered;
        result = await adapter.profileBackup.restore(await file!.text());
      } else if (adapter.profileBackup.restoreParts) {
        const texts = await Promise.all(ordered.map((file) => file.text()));
        result = await adapter.profileBackup.restoreParts(texts);
      } else {
        throw Object.assign(new Error(t('backup.partsUnsupported')), { code: 'INVALID_INPUT' });
      }
      setStatus(
        result.preserved
          ? t('backup.restoredWithPreserved', {
              documents: result.documents,
              folders: result.folders,
              preserved: result.preserved,
            })
          : t('backup.restored', { documents: result.documents, folders: result.folders }),
      );
      setSelectedFiles([]);
      if (fileInput.current) fileInput.current.value = '';
      const inspect = adapter.profileBackup.integrity;
      const next = inspect ? await inspect.call(adapter.profileBackup).catch(() => null) : null;
      setIntegrity(next ?? null);
    } catch (error: unknown) {
      const messages: Record<string, string> = {
        ALREADY_EXISTS: t('backup.restoreExisting'),
        INVALID_INPUT: t('backup.invalid'),
        LIMIT_EXCEEDED: t('backup.restoreTooLarge'),
        BACKUP_INTEGRITY: t('backup.integrityFailed'),
      };
      setStatus(messages[backupErrorCode(error) ?? ''] ?? t('backup.restoreFailed'));
    } finally {
      setBusy(false);
    }
  };

  const repairUnreadable = async () => {
    if (!adapter.profileBackup?.repair || !integrity) return;
    const count = integrity.documents;
    if (!window.confirm(t('backup.repairConfirm', { count }))) return;
    setBusy(true);
    setStatus('');
    try {
      const result = await adapter.profileBackup.repair();
      setStatus(t('backup.repaired', { count: result.discarded }));
      const inspect = adapter.profileBackup.integrity;
      const next = inspect ? await inspect.call(adapter.profileBackup).catch(() => null) : null;
      setIntegrity(next ?? null);
    } catch (error: unknown) {
      setStatus(errorText(error, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SpaceDialog
      open={open}
      onClose={onClose}
      labelledBy={titleId}
      title={t('backup.title')}
      closeLabel={t('backup.close')}
      closeOnBackdrop
      allowWhenBlocked
      className="space-profile-backup-dialog"
      actions={
        <>
          <button type="button" disabled={busy} onClick={onClose}>
            {t('backup.close')}
          </button>
          {selectedFiles.length > 0 && !selectedTooLarge && (
            <button
              type="button"
              className="is-primary"
              disabled={busy}
              onClick={() => void restoreBackup()}
            >
              {busy ? t('backup.restoring') : t('backup.restore')}
            </button>
          )}
        </>
      }
    >
      <p className="space-profile-backup-intro">{t('backup.intro')}</p>
      {integrity !== null && integrity.documents + integrity.folders > 0 && (
        <div className="space-profile-backup-error" role="alert">
          {integrity.documents > 0 && (
            <p>{t('backup.integrityWarning', { documents: integrity.documents })}</p>
          )}
          {integrity.folders > 0 && <p>{t('backup.repairBlocked')}</p>}
          {integrity.folders === 0 && adapter.profileBackup?.repair && (
            <>
              <button
                type="button"
                disabled={busy || !exported}
                onClick={() => void repairUnreadable()}
              >
                {t('backup.repair')}
              </button>
              <p>{t('backup.repairHint')}</p>
            </>
          )}
        </div>
      )}
      <div className="space-profile-backup-actions">
        <button type="button" disabled={busy} onClick={() => void exportBackup()}>
          <DatabaseBackup size={16} aria-hidden="true" />
          {t('backup.download')}
        </button>
        <label className="space-profile-backup-file">
          <span>{selectedFiles.length ? t('backup.replaceFile') : t('backup.selectFile')}</span>
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            multiple
            disabled={busy}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              setSelectedFiles(files);
              const tooLarge = files.some((file) => file.size > maxBytes);
              setStatus(
                tooLarge
                  ? t('backup.fileTooLarge')
                  : files.length === 1
                    ? t('backup.selectedFile', { name: files[0]?.name ?? '' })
                    : files.length > 1
                      ? t('backup.selectedFiles', { count: files.length })
                      : '',
              );
            }}
          />
        </label>
      </div>
      {selectedFiles.length > 1 && (
        <p className="space-profile-backup-status">{t('backup.partsHint')}</p>
      )}
      {selectedTooLarge && (
        <p className="space-profile-backup-error" role="alert">
          {t('backup.tooLargeHelp')}
        </p>
      )}
      <p className="space-profile-backup-status" role="status" aria-live="polite">
        {status || t('backup.status')}
      </p>
    </SpaceDialog>
  );
}
