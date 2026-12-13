import { useCallback, useId, useState } from 'react';
import { errorText, defaultT, errorHasCode } from './locale.ts';
import { SpaceDialog } from './SpaceDialog.tsx';
import type { SpaceAdapter } from './space-adapter.ts';
import type { Translator } from './locale.ts';
import { createId as requestId } from '@cospace/id';

/**
 * Read, edit and save the standing instructions the Agent follows.
 *
 * The preference belongs to the document, not to one entry point, so the Space
 * page and the Sidebar tab drive the same controller: whichever surface opens
 * it reads the accepted text, and both save with the same base version and
 * operation id. The draft is kept here rather than in the surface so closing
 * either dialog never leaves a half-saved copy behind.
 * @param {object} options - document id, host adapter, and translator.
 * @param {string|null} options.docId - document the document-scoped text belongs to.
 * @param {object} options.adapter - adapter exposing `reviewApi.request`.
 * @param {(key: string, vars?: object) => string} [options.t] - bound translator.
 * @returns {object} open state, draft text, save state and the actions that drive them.
 */
export function useDocumentPreferences({
  docId,
  adapter,
  t = defaultT,
}: {
  docId: string | null;
  adapter: SpaceAdapter;
  t?: Translator;
}) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<'global' | 'document'>('document');
  const [settings, setSettings] = useState<{
    global: { content: string; version: number } | null;
    document: { content: string; version: number } | null;
  } | null>(null);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [busy, setBusy] = useState(false);
  const saved = scope === 'global' ? settings?.global : settings?.document;
  const read = useCallback(
    async (scope: 'global' | 'document') => {
      const result = await adapter.reviewApi.request('readCollaboration', {
        docId: scope === 'document' ? (docId ?? undefined) : undefined,
      });
      const parseInstruction = (value: unknown) =>
        value &&
        typeof value === 'object' &&
        'content' in value &&
        typeof value.content === 'string'
          ? {
              content: value.content,
              version:
                typeof Reflect.get(value, 'version') === 'number'
                  ? (Reflect.get(value, 'version') as number)
                  : 0,
            }
          : null;
      return {
        global: parseInstruction(result.global),
        document: parseInstruction(result.document),
      };
    },
    [adapter, docId],
  );
  // Opening always reloads: another surface, another tab or the Agent may have
  // changed the text since this controller last read it.
  const openPreferences = useCallback(
    async (nextScope: 'global' | 'document' = 'document') => {
      setSettings(null);
      setError('');
      setScope(nextScope);
      setText('');
      setSaveState('idle');
      setOpen(true);
      setBusy(true);
      try {
        const next = await read(nextScope);
        setSettings(next);
        setText((nextScope === 'global' ? next.global : next.document)?.content || '');
      } catch (e) {
        setError(
          errorHasCode(e, 'METHOD_NOT_FOUND') ? t('collab.backendOutdated') : errorText(e, t),
        );
      } finally {
        setBusy(false);
      }
    },
    [read, t],
  );
  const save = useCallback(async () => {
    const current = scope === 'global' ? settings?.global : settings?.document;
    setSaveState('saving');
    try {
      await adapter.reviewApi.request('saveInstructions', {
        scope,
        docId: scope === 'document' ? (docId ?? undefined) : undefined,
        content: text,
        baseVersion: current?.version || 0,
        operationId: requestId(),
      });
      const next = await read(scope);
      setSettings(next);
      setSaveState('saved');
    } catch (e) {
      setError(errorHasCode(e, 'METHOD_NOT_FOUND') ? t('collab.backendOutdated') : errorText(e, t));
      setSaveState('error');
    }
  }, [adapter, docId, read, scope, settings, t, text]);
  const changeText = useCallback((value: string) => {
    setError('');
    setSaveState('idle');
    setText(value);
  }, []);
  const dismiss = useCallback(() => setOpen(false), []);
  return {
    open,
    scope,
    settings,
    error,
    text,
    saveState,
    busy,
    saved,
    openPreferences,
    save,
    changeText,
    dismiss,
  };
}

/**
 * The document preference dialog, shared by the Space page and the Sidebar tab.
 * @param {object} props - controller from `useDocumentPreferences` and the translator.
 * @param {object} props.preferences - controller state and actions.
 * @param {(key: string, vars?: object) => string} [props.t] - bound translator.
 * @returns {React.ReactElement} the preference dialog, or null while closed.
 */
export type DocumentPreferences = ReturnType<typeof useDocumentPreferences>;

export function SpaceDocumentPreferencesDialog({
  preferences,
  t = defaultT,
}: {
  preferences: DocumentPreferences;
  t?: Translator;
}) {
  const titleId = useId();
  const dirty =
    Boolean(preferences.settings) && preferences.text !== (preferences.saved?.content || '');
  const saveState = preferences.saveState;
  const status =
    saveState === 'saving'
      ? t('collab.saving')
      : saveState === 'saved'
        ? t('collab.saved')
        : saveState === 'error'
          ? t('collab.saveError')
          : '';
  return (
    <SpaceDialog
      open={preferences.open}
      onClose={preferences.dismiss}
      labelledBy={titleId}
      title={t('collab.documentTitle')}
      closeLabel={t('dialog.close')}
      closeOnBackdrop
      actions={
        <button
          type="button"
          className="is-primary"
          disabled={
            !dirty || saveState === 'saving' || preferences.busy || Boolean(preferences.error)
          }
          onClick={preferences.save}
        >
          {t('collab.save')}
        </button>
      }
    >
      {preferences.error && (
        <p className="space-collab-error" role="alert">
          {preferences.error}
        </p>
      )}
      {preferences.busy && !preferences.settings ? (
        <p role="status">{t('collab.loading')}</p>
      ) : (
        <>
          <textarea
            rows={8}
            maxLength={12000}
            value={preferences.text}
            onChange={(event) => preferences.changeText(event.target.value)}
            placeholder={t('collab.placeholder')}
          />
          <p className="space-collab-save-status" role="status">
            {status}
          </p>
        </>
      )}
    </SpaceDialog>
  );
}
