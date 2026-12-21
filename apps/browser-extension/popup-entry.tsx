import type { SessionHistory } from './session-history.ts';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChevronRight, Copy } from 'lucide-react';
import { ConflictPage } from './conflict-page.tsx';
import { compatibleCompanionVersion } from './bridge-access.ts';
import type { ReviewDocumentSummary } from '../../packages/adapter-contract/src/index.ts';
import { reviewDisplayName, translateExtension } from './i18n.ts';
import { agentAvatars } from '../../packages/review-ui/src/agents.generated.ts';
import { compareCompanionVersions } from './companion-version.ts';
import {
  agentRows,
  agentSummary,
  assistantPhase,
  promptKind as resolvePromptKind,
  setupView as resolveSetupView,
  type AgentReport,
  type AssistantSession,
  type PromptKind,
} from './popup-model.ts';
import { parseCompanionUpdateStatus, type CompanionUpdateStatus } from './companion-update.ts';
import { EXTENSION_DEBUG_BUILD, extensionDisplayVersion } from './build-info.ts';
// The brand master is vector: the popup draws it directly so the mark stays
// sharp at any device pixel ratio instead of being upscaled from a 32 px PNG.
import brandIcon from '../../assets/cospace-icon.svg';
import developmentManifest from './manifest.json' with { type: 'json' };
import './ui.css';

type BridgeStatus = 'checking' | 'online' | 'offline' | 'attention';

interface Envelope {
  ok?: boolean;
  result?: unknown;
  code?: string;
}

type ChipTone = 'success' | 'warn' | 'info' | 'danger' | 'idle';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const extensionId = chrome.runtime.id;
const t = translateExtension;
const promptTextKey: Record<PromptKind, string> = {
  install: 'popup.prompt.text',
  configure: 'popup.prompt.configureText',
  update: 'popup.prompt.updateText',
};

/** Extension version shown under the product name, like the design's header. */
const manifest = chrome.runtime.getManifest();
const extensionVersion = extensionDisplayVersion(manifest.version);
// Store installs can also have a public key. Match only our unpacked build.
const development = EXTENSION_DEBUG_BUILD || manifest.key === developmentManifest.key;

const promptCopiedKey: Record<PromptKind, string> = {
  install: 'popup.copy.promptCopied',
  configure: 'popup.copy.configurePromptCopied',
  update: 'popup.copy.updatePromptCopied',
};

/**
 * Build the text an Agent is asked to follow.
 *
 * Every placeholder is resolved before copying: `<executable>` becomes the
 * connector path the host reported and `<你的名字>` becomes the Agent's label, so
 * the copied text needs no editing. The generic entry keeps both placeholders
 * because it cannot know which Agent will read it.
 */
const agentPrompt = (kind: PromptKind, agent: string | null = null): string => {
  const executable = companionExecutable ?? '<executable>';
  const script = developmentConfigureScript ?? '<configure-script>';
  const home = developmentHome ?? '<dev-home>';
  const key =
    development && kind === 'configure'
      ? agent === 'codex'
        ? 'popup.prompt.developmentConfigureCodexText'
        : 'popup.prompt.developmentConfigureText'
      : promptTextKey[kind];
  return t(key, { extensionId })
    .replaceAll('<executable>', executable)
    .replaceAll('<configure-script>', script)
    .replaceAll('<dev-home>', home)
    .replaceAll('<你的名字>', agent ?? '<你的名字>')
    .replaceAll('<your-name>', agent ?? '<your-name>');
};

/** Connector path reported by the host, used to fill `<executable>` in prompts. */
let companionExecutable: string | null = null;
/** Development helper script and isolated home reported by the host. */
let developmentConfigureScript: string | null = null;
let developmentHome: string | null = null;

function connectionHint(code: string | undefined): string {
  switch (code) {
    case 'HOST_FORBIDDEN':
      return t('popup.bridge.forbidden', { extensionId });
    case 'HOST_START_FAILED':
      return t('popup.bridge.startFailed');
    case 'HOST_EXITED':
      return t('popup.bridge.exited');
    case 'HOST_NOT_FOUND':
      return t('popup.bridge.registrationMissing');
    default:
      return t('popup.bridge.unreachable');
  }
}

/** Detection ids that predate the author vocabulary (`claude-code` → `claude`). */
const AGENT_VOCABULARY: Record<string, string> = { 'claude-code': 'claude' };

const agentVocabulary = (id: string): string => AGENT_VOCABULARY[id] ?? id;

/** Read the host's Agent inventory; anything malformed is ignored, not guessed. */
function parseAgents(value: unknown): AgentReport[] {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.result)) return [];
  const agents = value.result.agents;
  if (!Array.isArray(agents)) return [];
  return agents.flatMap((item): AgentReport[] => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.installed !== 'boolean' ||
      typeof item.configured !== 'boolean' ||
      typeof item.labelled !== 'boolean'
    )
      return [];
    return [
      {
        id: item.id,
        installed: item.installed,
        configured: item.configured,
        labelled: item.labelled,
      },
    ];
  });
}

/** Treat missing or malformed history responses as unknown. */
function parseHistory(value: unknown): SessionHistory {
  if (isRecord(value) && value.ok === true && isRecord(value.result)) {
    const history = value.result.history;
    if (isRecord(history)) {
      if (history.state === 'absent') return { state: 'absent' };
      if (
        history.state === 'present' &&
        typeof history.at === 'number' &&
        Number.isSafeInteger(history.at) &&
        history.at > 0
      )
        return { state: 'present', at: history.at };
    }
  }
  return { state: 'unknown' };
}

function parseSessions(value: unknown): AssistantSession[] {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.result)) return [];
  const sessions = value.result.sessions;
  if (!Array.isArray(sessions)) return [];
  return sessions.flatMap((item): AssistantSession[] => {
    if (
      !isRecord(item) ||
      typeof item.instanceId !== 'string' ||
      typeof item.companionVersion !== 'string' ||
      typeof item.lastSeenAt !== 'number'
    )
      return [];
    return [
      {
        instanceId: item.instanceId,
        companionVersion: item.companionVersion,
        agent: typeof item.agent === 'string' ? item.agent : null,
        lastSeenAt: item.lastSeenAt,
      },
    ];
  });
}

function StatusChip({ tone, label, ring }: { tone: ChipTone; label: string; ring: boolean }) {
  return (
    <span className={`status-chip tone-${tone}${ring ? ' is-ring' : ''}`}>
      <span className="status-dot" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

/** How stale a session's last heartbeat is, in the popup's own words. */
function heartbeatAge(lastSeenAt: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - lastSeenAt) / 1000));
  if (seconds < 60) return t('popup.settings.secondsAgo', { count: seconds });
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t('popup.settings.minutesAgo', { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('popup.settings.hoursAgo', { count: hours });
  return t('popup.settings.daysAgo', { count: Math.round(hours / 24) });
}

function formatDate(value: unknown): string {
  if (typeof value !== 'string') return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const daysAgo = Math.round((today - day) / 86_400_000);
  if (daysAgo === 0) return t('popup.recent.today');
  if (daysAgo === 1) return t('popup.recent.yesterday');
  return new Intl.DateTimeFormat(t('formatLocale'), { month: 'numeric', day: 'numeric' }).format(
    date,
  );
}

async function readDocuments(): Promise<ReviewDocumentSummary[]> {
  const raw: unknown = await chrome.runtime.sendMessage({
    type: 'review-api',
    method: 'getDocumentSummaries',
  });
  const response: Envelope = isRecord(raw) ? raw : {};
  if (response.ok !== true || !Array.isArray(response.result)) return [];
  const documents = response.result.filter(
    (item): item is ReviewDocumentSummary =>
      isRecord(item) &&
      typeof item.id === 'string' &&
      typeof item.title === 'string' &&
      typeof item.version === 'number',
  );
  return documents
    .toSorted(
      (a, b) =>
        Date.parse(b.updatedAt ?? b.createdAt ?? '') - Date.parse(a.updatedAt ?? a.createdAt ?? ''),
    )
    .slice(0, 5);
}

function PopupApp() {
  const [bridge, setBridge] = useState<BridgeStatus>('checking');
  const [failure, setFailure] = useState<string>();
  const [bridgeDetail, setBridgeDetail] = useState(t('popup.bridge.checking'));
  const [bridgeIssue, setBridgeIssue] = useState<'environment' | 'update' | null>(null);
  const [hostVersion, setHostVersion] = useState<string | null>(null);
  const [sessions, setSessions] = useState<AssistantSession[]>([]);
  const [agents, setAgents] = useState<AgentReport[]>([]);
  const [history, setHistory] = useState<SessionHistory>({ state: 'unknown' });
  const [agentsFailed, setAgentsFailed] = useState(false);
  const [documents, setDocuments] = useState<ReviewDocumentSummary[]>([]);
  const [documentsLoaded, setDocumentsLoaded] = useState(false);
  const [documentsError, setDocumentsError] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<
    Record<string, { status: 'copied' | 'failed'; message: string }>
  >({});
  const [conflict, setConflict] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<CompanionUpdateStatus | null>(null);
  const [updateSwitching, setUpdateSwitching] = useState(false);
  const [updateActionPending, setUpdateActionPending] = useState(false);
  const [updateActionError, setUpdateActionError] = useState('');
  const updateStatusRef = useRef<HTMLElement>(null);
  const updateInitiatedHere = useRef(false);
  const bridgeRef = useRef<BridgeStatus>('checking');
  const bridgeCheck = useRef(0);
  const sessionEpoch = useRef(0);
  const sessionRequest = useRef(0);
  const copyAttempts = useRef<Record<string, number>>({});
  const copyTimers = useRef<Record<string, number>>({});

  function setBridgeState(next: BridgeStatus) {
    bridgeRef.current = next;
    setBridge(next);
  }

  async function refreshUpdateStatus(force = false): Promise<void> {
    if (development) return;
    try {
      const raw: unknown = await chrome.runtime.sendMessage({
        type: force ? 'companion-update-check' : 'companion-update-query',
      });
      const response: Envelope = isRecord(raw) ? raw : {};
      if (response.ok === true) {
        const status = parseCompanionUpdateStatus(response.result);
        setUpdateStatus(status);
        if (status) {
          setHostVersion(status.currentVersion);
          setUpdateSwitching(false);
        }
      } else if (response.code === 'SERVICE_DRAINING') setUpdateSwitching(true);
      else if (response.code === 'BRIDGE_IN_USE') setConflict(true);
      else setUpdateStatus(null);
    } catch {
      setUpdateStatus(null);
    }
  }

  async function startUpdate(): Promise<void> {
    if (updateActionPending) return;
    setUpdateActionPending(true);
    setUpdateActionError('');
    updateInitiatedHere.current = true;
    try {
      const raw: unknown = await chrome.runtime.sendMessage({ type: 'companion-update-start' });
      const response: Envelope = isRecord(raw) ? raw : {};
      if (response.ok !== true) {
        updateInitiatedHere.current = false;
        if (response.code === 'SERVICE_DRAINING') setUpdateSwitching(true);
        else
          setUpdateActionError(
            t(
              response.code === 'UPDATE_EXTENSION'
                ? 'popup.update.extensionNeeded'
                : 'popup.update.actionFailed',
            ),
          );
      }
      await refreshUpdateStatus();
    } catch {
      updateInitiatedHere.current = false;
      setUpdateActionError(t('popup.update.actionFailed'));
    } finally {
      setUpdateActionPending(false);
    }
  }

  async function checkBridge() {
    const attempt = ++bridgeCheck.current;
    const stateEpoch = sessionEpoch.current;
    setFailure(undefined);
    setBridgeState('checking');
    setBridgeIssue(null);
    setBridgeDetail(t('popup.bridge.checking'));
    setHostVersion(null);
    try {
      const raw: unknown = await chrome.runtime.sendMessage({ type: 'bridge-ping' });
      if (attempt !== bridgeCheck.current) return;
      const response: Envelope = isRecord(raw) ? raw : {};
      if (response.ok === true && isRecord(response.result)) {
        const version = compatibleCompanionVersion(response.result);
        if (version !== null) {
          // A disconnect broadcast can be the one produced by this very ping
          // failing. The error branches below must still report that probe's
          // result; only a success from before the disconnect is stale.
          if (stateEpoch !== sessionEpoch.current) {
            setBridgeState('offline');
            setBridgeDetail(t('popup.bridge.disconnected'));
            return;
          }
          setHostVersion(version);
          setConflict(false);
          setBridgeIssue(null);
          setBridgeState('online');
          setBridgeDetail(t('popup.bridge.companionVersion', { version }));
          await refreshSessions();
          return;
        }
        setHostVersion(null);
        setSessions([]);
        setBridgeIssue('update');
        setBridgeState('attention');
        setBridgeDetail(t('popup.bridge.incompatible'));
        return;
      }
      if (response.code === 'BRIDGE_IN_USE') {
        setSessions([]);
        setHostVersion(null);
        setBridgeIssue(null);
        setConflict(true);
        setBridgeState('offline');
        return;
      }
      if (
        response.code === 'UPDATE_EXTENSION' ||
        response.code === 'UPDATE_COMPANION' ||
        response.code === 'BRIDGE_PROTOCOL_MISMATCH'
      ) {
        setSessions([]);
        setHostVersion(null);
        setBridgeIssue('update');
        setBridgeState('attention');
        setBridgeDetail(t('popup.bridge.extensionMismatch'));
        return;
      }
      if (response.code === 'ENVIRONMENT_MISMATCH') {
        setSessions([]);
        setHostVersion(null);
        setBridgeIssue('environment');
        setBridgeState('attention');
        setBridgeDetail(t('popup.bridge.environmentMismatch'));
        return;
      }
      setSessions([]);
      setHostVersion(null);
      setBridgeIssue(null);
      setBridgeState('offline');
      setBridgeDetail(t('popup.bridge.disconnected'));
      // A failing ping also invalidates concurrent session reads. Check stored
      // history again before offering a first install, without probing the Host.
      if (response.code === 'HOST_NOT_FOUND' && !development) {
        // Ignore a delayed pre-disconnect read, even if it reports absence.
        ++sessionRequest.current;
        const reply: unknown = await chrome.runtime
          .sendMessage({ type: 'sessions' })
          .catch(() => undefined);
        if (attempt !== bridgeCheck.current) return;
        setHistory(parseHistory(reply));
      }
      setFailure(response.code);
    } catch {
      if (attempt !== bridgeCheck.current) return;
      setSessions([]);
      setHostVersion(null);
      setBridgeIssue(null);
      setBridgeState('offline');
      setBridgeDetail(t('popup.bridge.unreachable'));
    }
  }

  async function refreshSessions(): Promise<void> {
    const epoch = sessionEpoch.current;
    const request = ++sessionRequest.current;
    const current = () => request === sessionRequest.current && epoch === sessionEpoch.current;
    try {
      const raw: unknown = await chrome.runtime.sendMessage({ type: 'sessions' });
      if (!current()) return;
      const next = parseSessions(raw);
      setHistory(parseHistory(raw));
      // A bridge disconnect invalidates its sessions. Keep the remembered
      // timestamp for the idle state, but never present a stale session as live.
      setSessions(bridgeRef.current === 'online' ? next : []);
    } catch {
      if (!current()) return;
      setSessions([]);
    }
    try {
      const raw: unknown = await chrome.runtime.sendMessage({ type: 'agents' });
      if (!current()) return;
      setAgents(parseAgents(raw));
      companionExecutable =
        isRecord(raw) && isRecord(raw.result) && typeof raw.result.executable === 'string'
          ? raw.result.executable
          : null;
      developmentConfigureScript =
        isRecord(raw) && isRecord(raw.result) && typeof raw.result.configureScript === 'string'
          ? raw.result.configureScript
          : null;
      developmentHome =
        isRecord(raw) && isRecord(raw.result) && typeof raw.result.developmentHome === 'string'
          ? raw.result.developmentHome
          : null;
      // A request the worker does not answer arrives as `undefined`; that is a
      // failure, not an empty inventory.
      setAgentsFailed(
        !isRecord(raw) || raw.ok !== true || (isRecord(raw.result) && raw.result.failed === true),
      );
    } catch {
      if (!current()) return;
      setAgents([]);
    }
  }

  useEffect(() => {
    void checkBridge();
    void refreshSessions();
    void refreshUpdateStatus();
    const onRuntimeMessage = (raw: unknown) => {
      if (isRecord(raw) && raw.type === 'bridge-state' && typeof raw.inUse === 'boolean')
        setConflict(raw.inUse);
      if (isRecord(raw) && raw.type === 'companion-restarting') setUpdateSwitching(true);
      if (isRecord(raw) && raw.type === 'sessions-changed' && bridgeRef.current === 'online')
        setSessions(parseSessions({ ok: true, result: { sessions: raw.sessions } }));
      if (isRecord(raw) && raw.type === 'bridge-state' && raw.connected === true) {
        setUpdateSwitching(false);
        // A bridge ping itself broadcasts this event. Only start a check when
        // no check is already in flight, otherwise the answer would trigger
        // another ping forever.
        if (bridgeRef.current === 'offline' || bridgeRef.current === 'attention')
          void checkBridge();
        else void refreshSessions();
        void refreshUpdateStatus();
      }
      if (
        isRecord(raw) &&
        raw.type === 'bridge-state' &&
        raw.connected === false &&
        raw.inUse !== true
      ) {
        sessionEpoch.current += 1;
        setSessions([]);
        setHostVersion(null);
        if (bridgeRef.current === 'online') {
          setFailure(undefined);
          setBridgeDetail(t('popup.bridge.disconnected'));
          setBridgeState('offline');
        }
      }
    };
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    return () => chrome.runtime.onMessage.removeListener(onRuntimeMessage);
  }, []);
  useEffect(
    () => () => {
      for (const timer of Object.values(copyTimers.current)) window.clearTimeout(timer);
    },
    [],
  );

  const operationPhase = updateStatus?.operation?.phase;
  const updateInProgress =
    updateSwitching ||
    operationPhase === 'downloading' ||
    operationPhase === 'verifying' ||
    operationPhase === 'staged' ||
    operationPhase === 'waiting_for_agents' ||
    operationPhase === 'switching' ||
    operationPhase === 'reconnecting' ||
    operationPhase === 'rollback';
  useEffect(() => {
    if (
      updateInitiatedHere.current &&
      (operationPhase === 'succeeded' || operationPhase === 'failed')
    ) {
      updateStatusRef.current?.focus();
      updateInitiatedHere.current = false;
    }
  }, [operationPhase]);
  useEffect(() => {
    if (conflict || (!updateInProgress && updateStatus?.check.state !== 'checking')) return;
    const timer = window.setInterval(() => void refreshUpdateStatus(), 2500);
    return () => window.clearInterval(timer);
  }, [conflict, updateInProgress, updateStatus?.check.state]);

  useEffect(() => {
    if (conflict) return;
    void readDocuments()
      .then((nextDocuments) => {
        setDocuments(nextDocuments);
        setDocumentsError(false);
      })
      .catch(() => setDocumentsError(true))
      .finally(() => setDocumentsLoaded(true));
  }, [conflict]);

  async function copyText(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      try {
        area.select();
        return document.execCommand('copy');
      } catch {
        return false;
      } finally {
        area.remove();
      }
    }
  }

  /**
   * Give each copy button its own feedback, guarded against an older clipboard
   * promise or a later click overwriting the outcome of the current attempt.
   */
  async function copyWithFeedback(
    target: string,
    text: string,
    successMessage: string,
    clearAfter = 0,
  ) {
    const attempt = (copyAttempts.current[target] ?? 0) + 1;
    copyAttempts.current[target] = attempt;
    const prior = copyTimers.current[target];
    if (prior !== undefined) {
      window.clearTimeout(prior);
      delete copyTimers.current[target];
    }
    const copied = await copyText(text);
    if (copyAttempts.current[target] !== attempt) return;
    setCopyFeedback((current) => ({
      ...current,
      [target]: {
        status: copied ? 'copied' : 'failed',
        message: copied ? successMessage : t('popup.copy.failed'),
      },
    }));
    if (copied && clearAfter > 0)
      copyTimers.current[target] = window.setTimeout(() => {
        if (copyAttempts.current[target] !== attempt) return;
        setCopyFeedback((current) => {
          const next = { ...current };
          delete next[target];
          return next;
        });
        delete copyTimers.current[target];
      }, clearAfter);
  }

  async function copySetupPrompt(target: 'first-run' | 'update') {
    await copyWithFeedback(target, agentPrompt(promptKind), t(promptCopiedKey[promptKind]));
  }

  async function copyAgentPrompt(agent: string | null, target: string) {
    await copyWithFeedback(target, agentPrompt(promptKind, agent), t('popup.agent.copied'), 2000);
  }

  function openDocument(id: string) {
    void chrome.tabs.create({
      url: chrome.runtime.getURL(`review.html?id=${encodeURIComponent(id)}`),
    });
  }

  const recommendedVersion = updateStatus?.check.latestVersion;
  const currentSessions = bridge === 'offline' ? [] : sessions;
  const mcpVersions = [...new Set(currentSessions.map((runtime) => runtime.companionVersion))];
  const versionMismatch =
    hostVersion !== null && mcpVersions.some((version) => version !== hostVersion);
  const versionBehind = Boolean(
    recommendedVersion &&
    [hostVersion, ...mcpVersions].some(
      (version) =>
        version !== null &&
        version !== undefined &&
        compareCompanionVersions(version, recommendedVersion) === -1,
    ),
  );
  const restartNeeded =
    (operationPhase === 'succeeded' && (mcpVersions.length === 0 || versionMismatch)) ||
    Boolean(
      hostVersion &&
      mcpVersions.some((version) => compareCompanionVersions(version, hostVersion) === -1),
    );
  const updateAvailable = updateStatus?.check.state === 'available';
  const canSelfUpdate = updateStatus?.capabilities.includes('start') === true;
  const environmentMismatch = bridge === 'attention' && bridgeIssue === 'environment';
  const updateRequired =
    (!environmentMismatch && bridge === 'attention') ||
    updateAvailable ||
    operationPhase === 'retryable' ||
    operationPhase === 'failed' ||
    (!restartNeeded && (versionMismatch || versionBehind));
  // Detection cannot see every client (remote hosts, in-process plugins), so the
  // remembered session decides whether this machine has ever been configured.
  const phase = assistantPhase({
    sessions: currentSessions,
    lastSession: history.state === 'present' ? history : null,
    now: Date.now(),
  });
  const promptKind: PromptKind = resolvePromptKind({
    updateRequired,
    connectorOnline: bridge === 'online',
  });
  const autoUpdateView =
    updateSwitching ||
    (!environmentMismatch &&
      canSelfUpdate &&
      (updateAvailable ||
        updateInProgress ||
        operationPhase === 'retryable' ||
        operationPhase === 'failed' ||
        (operationPhase === 'succeeded' && restartNeeded)));
  const setupView = resolveSetupView({
    development,
    failure,
    bridge,
    phase,
    hostVersion,
    hasUpdateStatus: updateStatus !== null,
    hasSessions: currentSessions.length > 0,
    history: history.state,
  });
  const firstRun = setupView === 'first-run';
  const unknownDisconnected =
    setupView === 'unknown' &&
    !environmentMismatch &&
    (development || (!updateRequired && !autoUpdateView));
  const updateMessage =
    updateSwitching || operationPhase === 'switching' || operationPhase === 'rollback'
      ? t('popup.update.switching')
      : operationPhase === 'waiting_for_agents'
        ? t('popup.update.waiting')
        : operationPhase === 'reconnecting'
          ? t('popup.update.reconnecting')
          : operationPhase === 'downloading'
            ? t('popup.update.downloading')
            : operationPhase === 'verifying' || operationPhase === 'staged'
              ? t('popup.update.verifying')
              : operationPhase === 'retryable'
                ? t('popup.update.retryable')
                : operationPhase === 'failed'
                  ? t('popup.update.failed')
                  : updateAvailable && recommendedVersion
                    ? t('popup.update.available', { version: recommendedVersion })
                    : operationPhase === 'succeeded' && restartNeeded
                      ? t('popup.update.succeeded')
                      : restartNeeded
                        ? t('popup.update.restart')
                        : updateStatus?.check.state === 'checking'
                          ? t('popup.update.checking')
                          : updateStatus?.capabilities.includes('check') &&
                              updateStatus.check.state === 'unavailable'
                            ? t('popup.update.unavailable')
                            : null;
  const connectorChip =
    bridge === 'checking'
      ? { tone: 'info' as ChipTone, key: 'popup.chip.checking', ring: false }
      : updateInProgress
        ? { tone: 'info' as ChipTone, key: 'popup.chip.updating', ring: false }
        : operationPhase === 'failed'
          ? { tone: 'danger' as ChipTone, key: 'popup.chip.updateFailed', ring: false }
          : updateAvailable
            ? { tone: 'warn' as ChipTone, key: 'popup.chip.updateAvailable', ring: true }
            : bridge === 'attention'
              ? { tone: 'warn' as ChipTone, key: 'popup.chip.incompatible', ring: true }
              : bridge === 'online'
                ? { tone: 'success' as ChipTone, key: 'popup.chip.connected', ring: false }
                : { tone: 'idle' as ChipTone, key: 'popup.chip.notConnected', ring: true };
  // A stale locale catalog (Chrome caches `_locales` until the extension is
  // reloaded) must not leak a raw message key into the header.
  const versionText = t('popup.brandVersion', { version: extensionVersion });
  const versionLabel = versionText === 'popup.brandVersion' ? `v${extensionVersion}` : versionText;
  const versionTitle = EXTENSION_DEBUG_BUILD ? t('popup.debugBuildTitle') : undefined;
  const rows = agentRows(agents, currentSessions);
  const summary = agentSummary(rows);
  const activeAgents = summary.active;
  const unconfigured = summary.unconfigured;
  const agentName = (id: string): string =>
    reviewDisplayName(`agent.${agentVocabulary(id)}`) ?? t(`agent.${agentVocabulary(id)}`) ?? id;
  const agentMeta = (row: {
    id: string;
    state: string;
    companionVersion: string | null;
  }): string =>
    row.state === 'online'
      ? t('popup.agent.metaOnline', {
          version: row.companionVersion ?? '',
          age: heartbeatAge(
            currentSessions.find((session) => (session.agent ?? 'agent') === row.id)?.lastSeenAt ??
              Date.now(),
          ),
        })
      : row.state === 'idle'
        ? t('popup.agent.metaIdle')
        : t(bridge !== 'online' ? 'popup.agent.notConfigured' : 'popup.agent.metaUnconfigured');
  const mcpVersionLabel = mcpVersions.join(', ');
  const companionStatusMessage = unknownDisconnected
    ? bridge === 'checking'
      ? t('popup.bridge.checking')
      : development
        ? t('popup.bridge.development', { extensionId })
        : connectionHint(failure)
    : (updateMessage ??
      (environmentMismatch
        ? t('popup.bridge.environmentMismatch')
        : bridge === 'attention'
          ? t('popup.bridge.status.incompatible')
          : bridge === 'offline'
            ? t('popup.bridge.status.notConnected')
            : versionBehind && recommendedVersion
              ? t('popup.bridge.status.updateAvailable', { version: recommendedVersion })
              : versionMismatch
                ? t('popup.bridge.status.versionMismatch', {
                    hostVersion: hostVersion ?? '',
                    mcpVersion: mcpVersionLabel,
                  })
                : hostVersion && !mcpVersions.length
                  ? t('popup.bridge.status.waitingForAssistant', { version: hostVersion })
                  : hostVersion && mcpVersionLabel && recommendedVersion
                    ? t('popup.bridge.status.upToDate', {
                        hostVersion,
                        mcpVersion: mcpVersionLabel,
                      })
                    : hostVersion && mcpVersionLabel
                      ? t('popup.bridge.status.connectedNoLatest', {
                          hostVersion,
                          mcpVersion: mcpVersionLabel,
                        })
                      : t('popup.bridge.status.notConnected')));

  const copyMessage = (target: string): string => copyFeedback[target]?.message ?? '';
  const agentCopyLabel = (target: string, fallbackKey: string): string => {
    const status = copyFeedback[target]?.status;
    return t(
      status === 'copied'
        ? 'popup.agent.copied'
        : status === 'failed'
          ? 'popup.copy.failed'
          : fallbackKey,
    );
  };

  if (conflict)
    return <ConflictPage onRetry={() => void checkBridge()} checking={bridge === 'checking'} />;
  return (
    <main className="extension-popup" aria-labelledby="popup-title">
      <header className="popup-header">
        {settingsOpen ? (
          <>
            <div className="brand-copy">
              <h1 id="popup-title">{t('popup.agentSettingsTitle')}</h1>
              <p className="brand-version" title={versionTitle}>
                {versionLabel}
              </p>
            </div>
            <button className="settings-back" type="button" onClick={() => setSettingsOpen(false)}>
              {t('popup.settings.back')}
            </button>
          </>
        ) : (
          <>
            <img className="brand-logo" src={brandIcon} alt="" aria-hidden="true" />
            <div className="brand-copy">
              <h1 id="popup-title">{t('popup.workspaceTitle')}</h1>
              <p className="brand-version" title={versionTitle}>
                {versionLabel}
              </p>
            </div>
          </>
        )}
        {!settingsOpen && (
          <button
            className="status-pill"
            type="button"
            title={bridgeDetail}
            onClick={() => setSettingsOpen(true)}
          >
            <span className={`status-dot is-${connectorChip.tone}`} aria-hidden="true" />
            <span className="status-word">{t(connectorChip.key)}</span>
            <span className="status-separator" aria-hidden="true" />
            <span className="status-count">
              {t('popup.module.activeAgents', { count: activeAgents })}
            </span>
            <ChevronRight className="status-chevron" size={12} aria-hidden="true" />
          </button>
        )}
      </header>

      {settingsOpen ? (
        <section className="settings-screen" aria-label={t('popup.settings.label')}>
          {firstRun ? (
            <section className="settings-first-run" aria-labelledby="first-run-title">
              <h2 id="first-run-title" className="first-run-title">
                {t('popup.settings.firstRunTitle')}
              </h2>
              <p className="first-run-description">{t('popup.settings.firstRunDescription')}</p>
              <button
                className="copy-prompt-button"
                type="button"
                onClick={() => void copySetupPrompt('first-run')}
              >
                <Copy size={16} strokeWidth={1.8} aria-hidden="true" />
                {t('popup.settings.copyInstallPrompt')}
              </button>
              <p className="action-status" role="status" aria-live="polite">
                {copyMessage('first-run') || t('popup.settings.firstRunHint')}
              </p>
              <footer className="popup-footer settings-first-run-footer">
                <span className="privacy-mark" aria-hidden="true">
                  <svg viewBox="0 0 16 16">
                    <rect x="3" y="7" width="10" height="7" rx="1.5" />
                    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
                  </svg>
                </span>
                <span>{t('popup.privacy.localOnly')}</span>
              </footer>
            </section>
          ) : (
            <>
              <section className="settings-section">
                <h2 className="settings-section-title">{t('popup.settings.connection')}</h2>
                <ul className="settings-list">
                  <li className="settings-row">
                    <span className="settings-copy">
                      <strong>{t('popup.module.connector')}</strong>
                      <span>
                        {hostVersion
                          ? t('popup.settings.connectorMeta', { version: hostVersion })
                          : development && bridge === 'offline'
                            ? connectionHint(failure)
                            : bridgeDetail}
                      </span>
                    </span>
                    <StatusChip
                      tone={connectorChip.tone}
                      ring={connectorChip.ring}
                      label={t(connectorChip.key)}
                    />
                  </li>
                </ul>
              </section>
              <section className="settings-section">
                <div className="settings-heading">
                  <h2 className="settings-section-title">{t('popup.settings.agents')}</h2>
                  {rows.length > 0 && (
                    <span className="settings-summary">
                      {unconfigured === 0
                        ? t('popup.agent.summaryAll', { total: rows.length })
                        : t('popup.agent.summary', { total: rows.length, unconfigured })}
                    </span>
                  )}
                </div>
                <ul className="settings-list">
                  {rows.map((row) => (
                    <li className="settings-row" key={row.id}>
                      <img
                        className="agent-avatar"
                        src={agentAvatars[agentVocabulary(row.id)] ?? agentAvatars.agent}
                        alt=""
                        aria-hidden="true"
                      />
                      <span className="settings-copy">
                        <strong>{agentName(row.id)}</strong>
                        <span>{agentMeta(row)}</span>
                      </span>
                      {row.state === 'unconfigured' ? (
                        failure === 'HOST_NOT_FOUND' ? null : (
                          <button
                            className="agent-copy"
                            disabled={bridge !== 'online'}
                            type="button"
                            onClick={() => void copyAgentPrompt(row.id, `agent:${row.id}`)}
                          >
                            {agentCopyLabel(`agent:${row.id}`, 'popup.agent.copy')}
                          </button>
                        )
                      ) : (
                        <StatusChip
                          tone={row.state === 'online' ? 'success' : 'idle'}
                          ring={row.state !== 'online'}
                          label={t(
                            row.state === 'online' ? 'popup.chip.online' : 'popup.chip.configured',
                          )}
                        />
                      )}
                    </li>
                  ))}
                </ul>
                {agentsFailed && rows.length === 0 && (
                  <p className="agent-note" role="status">
                    {t('popup.agent.unavailable')}
                  </p>
                )}
                {bridge === 'online' && (
                  <div className="agent-other-block">
                    <button
                      className="agent-other"
                      type="button"
                      onClick={() => void copyAgentPrompt(null, 'other')}
                    >
                      {agentCopyLabel('other', 'popup.agent.other')}
                    </button>
                    <p className="agent-other-hint">{t('popup.agent.otherHint')}</p>
                  </div>
                )}
              </section>
              <section
                ref={updateStatusRef}
                tabIndex={-1}
                className="companion-version-status"
                aria-live="polite"
                hidden={environmentMismatch || (!updateMessage && bridge === 'online')}
              >
                {(updateMessage || bridge !== 'online') && <span>{companionStatusMessage}</span>}
                {updateStatus?.capabilities.includes('check') &&
                  !updateInProgress &&
                  updateStatus.check.state !== 'checking' && (
                    <button type="button" onClick={() => void refreshUpdateStatus(true)}>
                      {t('popup.update.check')}
                    </button>
                  )}
                {unknownDisconnected && bridge !== 'checking' && (
                  <button type="button" onClick={() => void checkBridge()}>
                    {t('popup.bridge.retry')}
                  </button>
                )}
              </section>
              {development || unknownDisconnected ? null : autoUpdateView ? (
                <>
                  {(operationPhase !== 'succeeded' || updateAvailable) && (
                    <h2 className="settings-prompt-title">{t('popup.update.title')}</h2>
                  )}
                  {(updateAvailable || updateInProgress || operationPhase === 'retryable') && (
                    <button
                      className="copy-prompt-button"
                      type="button"
                      aria-disabled={updateInProgress || updateActionPending}
                      onClick={() => {
                        if (!updateInProgress && !updateActionPending) void startUpdate();
                      }}
                    >
                      {t(
                        updateInProgress || updateActionPending
                          ? 'popup.update.working'
                          : operationPhase === 'retryable' || operationPhase === 'failed'
                            ? 'popup.update.retry'
                            : 'popup.update.action',
                      )}
                    </button>
                  )}
                  {operationPhase === 'failed' && (
                    <button
                      className="copy-prompt-button"
                      type="button"
                      onClick={() => void copySetupPrompt('update')}
                    >
                      <Copy size={16} strokeWidth={1.8} aria-hidden="true" />
                      {t('popup.settings.copyUpdatePrompt')}
                    </button>
                  )}
                  <p className="action-status" role="status">
                    {updateActionError || copyMessage('update')}
                  </p>
                </>
              ) : updateRequired ? (
                <>
                  <h2 className="settings-prompt-title">{t('popup.update.title')}</h2>
                  <p className="settings-prompt-description">
                    {t('popup.settings.updatePromptDescription')}
                  </p>
                  <button
                    className="copy-prompt-button"
                    type="button"
                    onClick={() => void copySetupPrompt('update')}
                  >
                    <Copy size={16} strokeWidth={1.8} aria-hidden="true" />
                    {t('popup.settings.copyUpdatePrompt')}
                  </button>
                  <p className="action-status" role="status" aria-live="polite">
                    {copyMessage('update')}
                  </p>
                </>
              ) : null}
            </>
          )}
        </section>
      ) : (
        <>
          <section className="recent-section" aria-labelledby="recent-title">
            <div className="recent-heading">
              <h2 id="recent-title">{t('popup.recent.title')}</h2>
              <span className="document-count">
                {documentsLoaded
                  ? t(documents.length === 1 ? 'popup.recent.countOne' : 'popup.recent.countMany', {
                      count: documents.length,
                    })
                  : t('popup.recent.loading')}
              </span>
            </div>

            {!documentsLoaded && (
              <p className="empty-state" role="status">
                {t('popup.recent.loading')}
              </p>
            )}
            {documentsLoaded && documentsError && (
              <p className="empty-state" role="status">
                {t('popup.recent.loadError')}
              </p>
            )}
            {documentsLoaded && !documentsError && documents.length === 0 && (
              <div className="empty-state">
                <span className="empty-mark" aria-hidden="true">
                  <svg viewBox="0 0 24 24">
                    <path d="M6.5 3.8h7l4 4v12.4h-11V3.8Z" />
                    <path d="M13.5 3.8v4.5H18M9 12h6m-6 3h6" />
                  </svg>
                </span>
                <strong>{t('popup.recent.emptyTitle')}</strong>
                <span>{t('popup.recent.emptyDescription')}</span>
              </div>
            )}

            <ul className="document-list" aria-label={t('popup.recent.listLabel')}>
              {documents.map((item) => {
                const pendingCount = item.pending ?? 0;
                const date = formatDate(item.updatedAt ?? item.createdAt);
                return (
                  <li key={item.id}>
                    <button
                      className="document-row"
                      type="button"
                      onClick={() => openDocument(item.id)}
                    >
                      <span className="document-mark" aria-hidden="true">
                        <svg viewBox="0 0 20 20">
                          <path d="M5 2.8h6.7L15 6.2v11H5V2.8Z" />
                          <path d="M11.5 2.8v3.7H15M7.5 10h5m-5 3h5" />
                        </svg>
                      </span>
                      <span className="document-copy">
                        <strong>{item.title || t('popup.recent.untitled')}</strong>
                        <span className="document-meta">
                          {date && <span className="document-date">{date}</span>}
                          {pendingCount > 0 && (
                            <>
                              {date && <span className="document-separator">·</span>}
                              <span className="review-state pending">
                                {t(
                                  pendingCount === 1
                                    ? 'popup.recent.pendingOne'
                                    : 'popup.recent.pendingMany',
                                  { count: pendingCount },
                                )}
                              </span>
                            </>
                          )}
                        </span>
                      </span>
                      <svg className="row-arrow" viewBox="0 0 20 20" aria-hidden="true">
                        <path d="m7.5 4.5 5.5 5.5-5.5 5.5" />
                      </svg>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          <button
            className="primary-button"
            type="button"
            onClick={() => void chrome.tabs.create({ url: chrome.runtime.getURL('review.html') })}
          >
            {t('popup.workspace.open')}
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M5 15 15 5M6 5h9v9" />
            </svg>
          </button>
          <footer className="popup-footer">
            <span className="privacy-mark" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <rect x="3" y="7" width="10" height="7" rx="1.5" />
                <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
              </svg>
            </span>
            <span>{t('popup.privacy.localOnly')}</span>
          </footer>
        </>
      )}
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing popup root element');
document.documentElement.lang = t('htmlLang');
document.title = t('name');
createRoot(root).render(<PopupApp />);
