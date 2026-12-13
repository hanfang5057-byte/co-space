import { useCallback, useEffect, useId, useState } from 'react';
import { createDocx, exportFileName } from './export.ts';
import { supportsCapability } from '../../adapter-contract/src/index.ts';
import { SpaceDialog } from './SpaceDialog.tsx';
import { defaultT } from './locale.ts';
import type { SpaceAdapter } from './space-adapter.ts';
import type { Translator } from './locale.ts';

/**
 * Read one document and hand the exported bytes to the host save capability.
 *
 * Both surfaces export the same accepted content through the same path, so a
 * Sidebar export and a page export cannot diverge. The caller owns the failure
 * message because each surface reports errors in its own place.
 * @param {object} options - document id and the host adapter.
 * @param {string|null} options.docId - document to export.
 * @param {object} options.adapter - adapter exposing `reviewApi.request` and `files.saveExport`.
 * @returns {{exporting: boolean, exportDocument: (format: 'md'|'docx') => Promise<boolean>}} export state and action.
 */
export function useDocumentExport({
  docId,
  adapter,
  t = defaultT,
}: {
  docId: string | null;
  adapter: SpaceAdapter;
  t?: Translator;
}) {
  const [exporting, setExporting] = useState(false);
  const exportDocument = useCallback(
    async (format: 'md' | 'docx'): Promise<boolean> => {
      if (!docId) return false;
      setExporting(true);
      try {
        const snapshot = await adapter.reviewApi.request('readDocument', { docId });
        if (!snapshot || typeof snapshot.content !== 'string') return false;
        const filename = exportFileName(
          snapshot.title || t('export.untitled'),
          format,
          t('export.untitled'),
        );
        const file =
          format === 'md'
            ? {
                name: filename,
                type: 'text/markdown;charset=utf-8',
                bytes: new TextEncoder().encode(snapshot.content),
              }
            : format === 'docx'
              ? {
                  name: filename,
                  type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  bytes: new Uint8Array(await createDocx(snapshot.content).arrayBuffer()),
                }
              : null;
        if (
          !file ||
          !supportsCapability(adapter.capabilities, 'files.export.save') ||
          typeof adapter.files?.saveExport !== 'function'
        )
          return false;
        return (await adapter.files.saveExport(file)) === true;
      } catch {
        return false;
      } finally {
        setExporting(false);
      }
    },
    [docId, adapter, t],
  );
  return { exporting, exportDocument };
}

/**
 * The Agent handoff dialog: CoSpace cannot start an Agent turn on its own, so
 * both surfaces show the exact prompt for the user to paste into the composer.
 * @param {object} props - pending task, host adapter, translator, and close handler.
 * @param {{kind: 'create'|'review', docId?: string} | null} props.task - task the prompt is for.
 * @param {object} props.adapter - host adapter carrying the MCP readiness flag.
 * @param {(key: string, vars?: object) => string} [props.t] - bound translator.
 * @param {() => void} props.onClose - closes the dialog.
 * @returns {React.ReactElement} the prompt dialog, or null while closed.
 */
export function SpaceAgentPromptDialog({
  task,
  adapter,
  t = defaultT,
  onClose,
}: {
  task: { kind: 'create' | 'review'; docId?: string } | null;
  adapter: SpaceAdapter;
  t?: Translator;
  onClose(): void;
}) {
  const [copied, setCopied] = useState(false);
  const titleId = useId();
  useEffect(() => {
    setCopied(false);
  }, [task]);
  const promptText = task
    ? task.docId
      ? t('agentPrompt.review', {
          documentReference: `space:${encodeURIComponent(task.docId)}`,
        })
      : t('agentPrompt.create')
    : '';
  const copy = async () => {
    try {
      await copyTextWithFallback(promptText, adapter?.clipboard?.writeText);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <SpaceDialog
      open={Boolean(task)}
      onClose={onClose}
      labelledBy={titleId}
      title={t('agentPrompt.title')}
      closeLabel={t('dialog.close')}
      actions={
        <>
          <button type="button" onClick={onClose}>
            {t('dialog.close')}
          </button>
          <button type="button" className="is-primary" onClick={copy}>
            {copied ? t('agentPrompt.copied') : t('agentPrompt.copy')}
          </button>
        </>
      }
    >
      {adapter.prompts?.mcpReady === false && <p>{t('agentPrompt.mcpMissing')}</p>}
      <textarea readOnly rows={8} value={promptText} />
    </SpaceDialog>
  );
}

/** Copy text through the async Clipboard API, falling back to the browser's
 * selection-based copy command when permission is denied by the host page. */
export async function copyTextWithFallback(
  text: string,
  writeText?: (text: string) => Promise<void>,
): Promise<void> {
  try {
    if (typeof writeText === 'function') await writeText(text);
    else if (
      typeof navigator !== 'undefined' &&
      typeof navigator.clipboard?.writeText === 'function'
    )
      await navigator.clipboard.writeText(text);
    else throw new Error('Clipboard API unavailable');
    return;
  } catch {
    /* Fall through to the user-gesture-compatible legacy path. */
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  field.setSelectionRange(0, field.value.length);
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) throw new Error('Clipboard write failed');
}
