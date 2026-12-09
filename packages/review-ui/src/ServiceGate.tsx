import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createServiceState } from './service-state.ts';
import { DraftGuardContext, ServiceBlockedContext } from './service-context.ts';
import { errorText } from './locale.ts';
import { themeRootProps } from './theme/index.ts';
import type { AdapterBridge } from '../../adapter-contract/src/index.ts';
import type { DraftGuard } from './service-context.ts';

type Translator = (key: string, vars?: Record<string, string | number>) => string;
interface ServiceStatus {
  phase: 'loading' | 'checking' | 'ready' | 'failed';
  error: unknown | null;
}
type GateAdapter = AdapterBridge & { theme?: { tokens?: Record<string, string> } };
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
          {Boolean(status.error) && (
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
