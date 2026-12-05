import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createServiceState } from './service-state.js';
import { ServiceBlockedContext } from './service-context.js';
import { errorText } from './locale.js';
import { themeRootProps } from './theme/index.js';

const probeService = async request => {
  const snapshot = await request('getTreeSnapshot', {});
  if (!snapshot || !Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.documents) || !Number.isSafeInteger(snapshot.treeRevision)) {
    throw Object.assign(new Error('Invalid service response'), { code: 'INTERNAL_ERROR' });
  }
};

// Keep an already-open editor mounted while the workspace is blocked, so a
// connection failure does not discard an unsaved draft.
export function ServiceGate({ adapter, t, theme, surface = 'page', children }) {
  const titleId = useId();
  const retryRef = useRef(null);
  const controller = useRef(null);
  const [status, setStatus] = useState({ phase: 'loading', error: null });
  const [hasOpened, setHasOpened] = useState(false);
  const request = adapter.core.request;
  useEffect(() => {
    setStatus({ phase: 'loading', error: null });
    const state = createServiceState(request, probeService, next => {
      setStatus(next);
      if (next.phase === 'ready') setHasOpened(true);
    });
    controller.current = state;
    void state.retry();
    return () => { controller.current = null; state.dispose(); };
  }, [request]);
  const guardedRequest = useCallback((...args) => {
    if (!controller.current) return Promise.reject(Object.assign(new Error('Service is not ready'), { code: 'SERVICE_STOPPING' }));
    return controller.current.run(...args);
  }, []);
  const guardedAdapter = useMemo(() => ({ ...adapter, core: { ...adapter.core, request: guardedRequest } }), [adapter, guardedRequest]);
  useEffect(() => { if (status.phase === 'failed') retryRef.current?.focus(); }, [status.phase]);
  const blocked = status.phase !== 'ready';
  return <div {...themeRootProps(surface, { className: 'space-service-gate', tokens: (theme ?? adapter?.theme)?.tokens })}>
    {hasOpened && <div className="space-service-content" hidden={blocked} inert={blocked}><ServiceBlockedContext.Provider value={blocked}>{children(guardedAdapter)}</ServiceBlockedContext.Provider></div>}
    {blocked && <div className="space-service-unavailable">
      {status.error ? <section role="alert" aria-labelledby={titleId}>
        <h2 id={titleId}>{t('service.unavailableTitle')}</h2>
        <p>{t('service.unavailableDescription')}</p>
        <p>{errorText(status.error, t)}</p>
      </section> : <p>{t('service.checking')}</p>}
      {status.error && <button ref={retryRef} type="button" disabled={status.phase === 'checking'} onClick={() => void controller.current?.retry()}>{status.phase === 'checking' ? t('service.checking') : t('status.retry')}</button>}
    </div>}
  </div>;
}
