import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createServiceState } from './service-state.js';
import { DraftGuardContext, ServiceBlockedContext } from './service-context.js';
import { errorText } from './locale.js';
import { dismissPluginBehind, isPluginBehindDismissed } from './service-notice.js';
import { serviceCompatibilityState } from './service-compatibility.js';
import { themeRootProps } from './theme/index.js';

const newOperationId = () => (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
  ? crypto.randomUUID()
  : `op-${Date.now()}-${Math.random().toString(16).slice(2)}`);
// A host can mount both a page and sidebar in one window. A restart from one
// surface must first prepare drafts owned by the other mounted surfaces too.
const windowDraftGuards = new Set();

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
  const [serviceStatus, setServiceStatus] = useState(null);
  const [notice, setNotice] = useState({ busy: false, error: null, copied: false });
  const [pluginBehindDismissed, setPluginBehindDismissed] = useState(false);
  const draftGuards = useRef(windowDraftGuards);
  const registerDraftGuard = useCallback(guard => {
    draftGuards.current.add(guard);
    return () => draftGuards.current.delete(guard);
  }, []);
  const prepareDrafts = useCallback(async () => {
    for (const guard of draftGuards.current) if (!await guard.prepare()) return false;
    return true;
  }, []);
  const drafts = useMemo(() => ({ register: registerDraftGuard, prepare: prepareDrafts }), [registerDraftGuard, prepareDrafts]);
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
  // Preflight the host-owned daemon once the workspace is ready. The status
  // separates "this plugin is behind the service" from "the service is behind
  // this plugin"; only the latter may replace the daemon.
  useEffect(() => {
    if (!service || typeof service.status !== 'function') return;
    let cancelled = false;
    void service.status().then(next => {
      if (!cancelled && next && typeof next === 'object') setServiceStatus(next);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [service]);
  const runAction = async (action, success) => {
    if (typeof action !== 'function') return;
    setNotice(current => ({ ...current, busy: true, error: null }));
    try {
      if (!await prepareDrafts()) throw Object.assign(new Error('Unsaved changes'), { code: 'UNSAVED_CHANGES' });
      const result = await action();
      if (success(result)) {
        if ([...draftGuards.current].some(guard => guard.isDirty())) throw Object.assign(new Error('Unsaved changes'), { code: 'UNSAVED_CHANGES' });
        // A replaced or migrated daemon ends this page's UI session; reloading
        // re-admits the page against the replacement.
        window.location.reload();
        return;
      }
      setServiceStatus(current => current && { ...current, ...result });
      setNotice(current => ({ ...current, busy: false }));
    } catch (error) {
      setNotice(current => ({ ...current, busy: false, error }));
    }
  };
  useEffect(() => {
    setPluginBehindDismissed(Boolean(serviceStatus && typeof window !== 'undefined' && isPluginBehindDismissed(window.localStorage, serviceStatus)));
  }, [serviceStatus]);
  const dismissPluginBehindNotice = () => {
    if (serviceStatus) dismissPluginBehind(typeof window === 'undefined' ? null : window.localStorage, serviceStatus);
    setPluginBehindDismissed(true);
  };
  const restartService = () => runAction(() => service?.restart?.(newOperationId()), result => result?.restarted === true);
  const upgradeService = () => runAction(() => service?.upgrade?.(newOperationId()), result => result?.dataLayoutVersion != null && result?.restarted !== false);
  // The host owns how it is upgraded; the page only offers to copy that text.
  const upgradeCommand = typeof service?.upgradeCommand === 'function'
    ? service.upgradeCommand(serviceStatus?.version || serviceStatus?.targetVersion)
    : null;
  const copyUpgrade = async () => {
    if (!upgradeCommand) return;
    try {
      await navigator.clipboard.writeText(upgradeCommand);
      setNotice(current => ({ ...current, copied: true }));
    } catch {
      setNotice(current => ({ ...current, copied: false }));
    }
  };
  const guardedRequest = useCallback((...args) => {
    if (!controller.current) return Promise.reject(Object.assign(new Error('Service is not ready'), { code: 'SERVICE_STOPPING' }));
    return controller.current.run(...args);
  }, []);
  const guardedAdapter = useMemo(() => ({ ...adapter, core: { ...adapter.core, request: guardedRequest } }), [adapter, guardedRequest]);
  useEffect(() => { if (status.phase === 'failed') retryRef.current?.focus(); }, [status.phase]);
  const busyConnections = Boolean(notice.busy);
  const compatibility = serviceCompatibilityState(serviceStatus, pluginBehindDismissed);
  const { protocolBlocked, dataLayoutBlocked } = compatibility;
  const blocked = status.phase !== 'ready' || compatibility.blocked;
  const migrationRequired = Boolean(serviceStatus?.migrationRequired);
  const pluginBehind = compatibility.pluginBehind;
  const serviceBehind = Boolean(serviceStatus?.upgradeRequired && !blocked && hasOpened);
  // Compatibility failures take precedence over version advice. A version
  // notice is non-blocking only after protocol and data compatibility pass.
  const stateNotice = protocolBlocked || dataLayoutBlocked || migrationRequired || pluginBehind;
  const showNotice = stateNotice || serviceBehind;
  const activeLine = serviceStatus && (serviceStatus.activeMcpClients || serviceStatus.activeUiSessions)
    ? t('service.upgradeBusy', { agents: serviceStatus.activeMcpClients || 0, pages: serviceStatus.activeUiSessions || 0 })
    : null;
  return <div {...themeRootProps(surface, { className: 'space-service-gate', tokens: (theme ?? adapter?.theme)?.tokens })}>
    {hasOpened && <div className="space-service-content"><DraftGuardContext.Provider value={drafts}><ServiceBlockedContext.Provider value={blocked}>{children(guardedAdapter)}</ServiceBlockedContext.Provider></DraftGuardContext.Provider></div>}
    {showNotice && <div className="space-service-upgrade" role="region" aria-label={protocolBlocked ? t('service.protocolBlockedTitle') : dataLayoutBlocked ? t('service.dataBlockedTitle') : migrationRequired ? t('service.migrationTitle') : pluginBehind ? t('service.pluginBehindTitle') : t('service.upgradeTitle')}>
      <div>
        {protocolBlocked ? <>
          <strong>{t('service.protocolBlockedTitle')}</strong>
          <p role="alert">{t('service.protocolBlockedDescription', { running: serviceStatus.protocolVersion ?? '—', expected: serviceStatus.supportedProtocolVersion ?? '—' })}</p>
        </> : dataLayoutBlocked ? <>
          <strong>{t('service.dataBlockedTitle')}</strong>
          <p role="alert">{t('service.dataBlockedDescription', { running: serviceStatus.dataLayoutVersion ?? '—', expected: serviceStatus.supportedDataLayoutVersion ?? '—' })}</p>
        </> : migrationRequired ? <>
          <strong>{t('service.migrationTitle')}</strong>
          <p role="status" aria-live="polite">{t('service.migrationDescription', { layout: serviceStatus.dataLayoutVersion ?? '—' })}</p>
        </> : pluginBehind ? <>
          <strong>{t('service.pluginBehindTitle')}</strong>
          <p role="status" aria-live="polite">{t('service.pluginBehindDescription', { running: serviceStatus.version || '—', expected: serviceStatus.expectedVersion || '—' })}</p>
        </> : <>
          <strong>{t('service.upgradeTitle')}</strong>
          <p role="status" aria-live="polite">{t('service.upgradeDescription', { running: serviceStatus.version || '—', expected: serviceStatus.expectedVersion || '—' })}</p>
          {activeLine && <p>{activeLine}</p>}
        </>}
        {notice.error && <p role="alert">{notice.error.code === 'UNSAVED_CHANGES' ? t('service.unsavedChanges') : errorText(notice.error, t)}</p>}
      </div>
      {protocolBlocked || dataLayoutBlocked ? null : migrationRequired
        ? <button type="button" disabled={busyConnections} onClick={() => void upgradeService()}>{busyConnections ? t('service.migrationUpgrading') : t('service.migrationUpgrade')}</button>
        : pluginBehind
          ? <>{upgradeCommand ? <button type="button" onClick={() => void copyUpgrade()}>{notice.copied ? t('service.copied') : t('service.copyUpgrade')}</button> : null}<button type="button" className="space-service-dismiss" aria-label={t('service.dismiss')} title={t('service.dismiss')} onClick={dismissPluginBehindNotice}>×</button></>
          : <button type="button" disabled={busyConnections} onClick={() => void restartService()}>{busyConnections ? t('service.upgradeRestarting') : t('service.upgradeRestart')}</button>}
    </div>}
    {blocked && !stateNotice && <div className="space-service-unavailable">
      {status.error ? <section role="alert" aria-labelledby={titleId}>
        <h2 id={titleId}>{t('service.unavailableTitle')}</h2>
        <p>{t('service.unavailableDescription')}</p>
        <p>{errorText(status.error, t)}</p>
      </section> : <p>{t('service.checking')}</p>}
      {status.error && <button ref={retryRef} type="button" disabled={status.phase === 'checking'} onClick={() => void controller.current?.retry()}>{status.phase === 'checking' ? t('service.checking') : t('status.retry')}</button>}
    </div>}
  </div>;
}
