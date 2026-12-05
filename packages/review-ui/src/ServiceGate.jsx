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
  const [upgrade, setUpgrade] = useState(null);
  const request = adapter.core.request;
  const service = adapter.service;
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
  // Preflight the host-owned daemon once the workspace is ready: a plugin
  // update can leave a version or build drift that still answers requests,
  // and the page offers an explicit restart instead of failing later.
  useEffect(() => {
    if (!service || typeof service.status !== 'function' || status.phase !== 'ready') return;
    let cancelled = false;
    void service.status().then(next => {
      if (!cancelled && next && typeof next === 'object' && next.upgradeRequired) setUpgrade({ state: next, busy: false, error: null });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [service, status.phase]);
  const restartService = async () => {
    if (typeof service?.restart !== 'function') return;
    setUpgrade(current => current && { ...current, busy: true, error: null });
    try {
      const result = await service.restart();
      // A restarted daemon ends this page's UI session; reloading re-admits
      // the page against the replacement instead of leaving stale handles.
      if (result?.restarted) { window.location.reload(); return; }
      setUpgrade(current => current && { ...current, busy: false, state: { ...current.state, ...result } });
    } catch (error) {
      setUpgrade(current => current && { ...current, busy: false, error });
    }
  };
  const guardedRequest = useCallback((...args) => {
    if (!controller.current) return Promise.reject(Object.assign(new Error('Service is not ready'), { code: 'SERVICE_STOPPING' }));
    return controller.current.run(...args);
  }, []);
  const guardedAdapter = useMemo(() => ({ ...adapter, core: { ...adapter.core, request: guardedRequest } }), [adapter, guardedRequest]);
  useEffect(() => { if (status.phase === 'failed') retryRef.current?.focus(); }, [status.phase]);
  const blocked = status.phase !== 'ready';
  const upgradeBusy = Boolean(upgrade?.state?.activeMcpClients || upgrade?.state?.activeUiSessions);
  return <div {...themeRootProps(surface, { className: 'space-service-gate', tokens: (theme ?? adapter?.theme)?.tokens })}>
    {hasOpened && <div className="space-service-content" hidden={blocked} inert={blocked}><ServiceBlockedContext.Provider value={blocked}>{children(guardedAdapter)}</ServiceBlockedContext.Provider></div>}
    {hasOpened && upgrade && !blocked && <div className="space-service-upgrade" role="region" aria-label={t('service.upgradeTitle')}>
      <div>
        <strong>{t('service.upgradeTitle')}</strong>
        <p role="status" aria-live="polite">{t('service.upgradeDescription', { running: upgrade.state.version || '—', expected: upgrade.state.expectedVersion || '—' })}</p>
        {upgradeBusy && <p>{t('service.upgradeBusy', { agents: upgrade.state.activeMcpClients || 0, pages: upgrade.state.activeUiSessions || 0 })}</p>}
        {upgrade.error && <p role="alert">{errorText(upgrade.error, t)}</p>}
      </div>
      <button type="button" disabled={upgrade.busy} onClick={() => void restartService()}>{upgrade.busy ? t('service.upgradeRestarting') : t('service.upgradeRestart')}</button>
    </div>}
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
