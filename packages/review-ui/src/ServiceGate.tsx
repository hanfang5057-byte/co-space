import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createServiceState } from './service-state.ts';
import { DraftGuardContext, ServiceBlockedContext } from './service-context.ts';
import { errorText } from './locale.ts';
import { themeRootProps } from './theme/index.ts';
import type { AdapterBridge, StorageRepairResult } from '../../adapter-contract/src/index.ts';
import type { DraftGuard } from './service-context.ts';

type Translator = (key: string, vars?: Record<string, string | number>) => string;
interface ServiceStatus {
  phase: 'loading' | 'checking' | 'ready' | 'failed';
  error: unknown | null;
}
type GateAdapter = AdapterBridge & { theme?: { tokens?: Record<string, string> } };
interface RepairState {
  phase: 'idle' | 'running' | 'done' | 'failed';
  error?: unknown;
  result?: StorageRepairResult;
}
/** Codes a profile conversion can actually clear; other failures keep the plain retry. */
const REPAIRABLE_ERROR_CODES = new Set(['DATA_LAYOUT_MIGRATION_REQUIRED']);
const errorCodeOf = (error: unknown): string | null =>
  error !== null &&
  typeof error === 'object' &&
  'code' in error &&
  typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : null;
const windowDraftGuards = new Set<DraftGuard>();
const probeCore = async (request: (...args: unknown[]) => Promise<unknown>) => {
  const snapshot = await request('getTreeSnapshot', {});
  const tree =
    snapshot !== null && typeof snapshot === 'object'
      ? (snapshot as { nodes?: unknown; documents?: unknown; treeRevision?: unknown })
      : null;
  if (
    !tree ||
    !Array.isArray(tree.nodes) ||
    !Array.isArray(tree.documents) ||
    !Number.isSafeInteger(tree.treeRevision)
  )
    throw Object.assign(new Error('Invalid review core response'), { code: 'INTERNAL_ERROR' });
};

/** Keep the shared editor mounted while the host-provided Review API reconnects. */
export function ServiceGate({
  adapter,
  t,
  theme,
  surface = 'page',
  children,
}: {
  adapter: GateAdapter;
  t: Translator;
  theme?: { tokens?: Record<string, string> };
  surface?: 'page' | 'sidebar';
  children: (adapter: GateAdapter) => React.ReactNode;
}) {
  const titleId = useId();
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const controller = useRef<ReturnType<typeof createServiceState> | null>(null);
  const [status, setStatus] = useState<ServiceStatus>({ phase: 'loading', error: null });
  const [hasOpened, setHasOpened] = useState(false);
  const [repair, setRepair] = useState<RepairState>({ phase: 'idle' });
  const registerDraftGuard = useCallback((guard: DraftGuard) => {
    windowDraftGuards.add(guard);
    return () => windowDraftGuards.delete(guard);
  }, []);
  const prepareDrafts = useCallback(async () => {
    for (const guard of windowDraftGuards) if (!(await guard.prepare())) return false;
    return true;
  }, []);
  const drafts = useMemo(
    () => ({ register: registerDraftGuard, prepare: prepareDrafts }),
    [registerDraftGuard, prepareDrafts],
  );
  const request = adapter.reviewApi.request;
  useEffect(() => {
    setStatus({ phase: 'loading', error: null });
    setRepair({ phase: 'idle' });
    const state = createServiceState(
      (...args: unknown[]) => request(args[0] as never, args[1] as never, args[2] as never),
      probeCore,
      (next: ServiceStatus) => {
        setStatus(next);
        if (next.phase === 'ready') setHasOpened(true);
      },
    );
    controller.current = state;
    void state.retry();
    return () => {
      controller.current = null;
      state.dispose();
    };
  }, [request]);
  const repairStorage = adapter.runtime?.repairStorage;
  const repairable =
    typeof repairStorage === 'function' &&
    status.phase === 'failed' &&
    REPAIRABLE_ERROR_CODES.has(errorCodeOf(status.error) ?? '');
  const runRepair = useCallback(async () => {
    if (typeof repairStorage !== 'function' || repair.phase === 'running') return;
    setRepair({ phase: 'running' });
    try {
      const result = await repairStorage();
      setRepair({ phase: 'done', result });
      await controller.current?.retry();
    } catch (failure: unknown) {
      setRepair({ phase: 'failed', error: failure });
    }
  }, [repairStorage, repair.phase]);
  const guardedRequest = useCallback(
    (method: never, args?: never) =>
      controller.current?.run(method, args) ??
      Promise.reject(
        Object.assign(new Error('Review core is not ready'), { code: 'SERVICE_STOPPING' }),
      ),
    [],
  );
  const guardedAdapter = useMemo(
    () =>
      ({ ...adapter, reviewApi: { ...adapter.reviewApi, request: guardedRequest } }) as GateAdapter,
    [adapter, guardedRequest],
  );
  useEffect(() => {
    if (status.phase === 'failed') retryRef.current?.focus();
  }, [status.phase]);
  const blocked = status.phase !== 'ready';
  return (
    <div
      {...themeRootProps(surface, {
        className: 'space-service-gate',
        tokens: (theme ?? adapter?.theme)?.tokens,
      })}
    >
      {hasOpened && (
        <div className="space-service-content">
          <DraftGuardContext.Provider value={drafts}>
            <ServiceBlockedContext.Provider value={blocked}>
              {children(guardedAdapter)}
            </ServiceBlockedContext.Provider>
          </DraftGuardContext.Provider>
        </div>
      )}
      {blocked && (
        <div className="space-service-unavailable">
          {status.error ? (
            <section role="alert" aria-labelledby={titleId}>
              <h2 id={titleId}>{t('service.unavailableTitle')}</h2>
              <p>{t('service.unavailableDescription')}</p>
              <p>{errorText(status.error, t)}</p>
            </section>
          ) : (
            <p>{t('service.checking')}</p>
          )}
          {repairable && (
            <section className="space-service-repair">
              <h3>{t('service.repairTitle')}</h3>
              <p>{t('service.repairDescription')}</p>
              <button
                type="button"
                disabled={repair.phase === 'running'}
                onClick={() => void runRepair()}
              >
                {repair.phase === 'running'
                  ? t('service.repairRunning')
                  : t('service.repairAction')}
              </button>
              {repair.phase === 'done' && repair.result && (
                <p role="status">
                  {t('service.repairDone', { documents: repair.result.documents })}
                  {repair.result.backup
                    ? ` ${t('service.repairBackup', { backup: repair.result.backup })}`
                    : ''}
                </p>
              )}
              {repair.phase === 'failed' && <p role="alert">{errorText(repair.error, t)}</p>}
            </section>
          )}
          {Boolean(status.error) && !repairable && (
            <button
              ref={retryRef}
              type="button"
              disabled={status.phase === 'checking'}
              onClick={() => void controller.current?.retry()}
            >
              {status.phase === 'checking' ? t('service.checking') : t('status.retry')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
