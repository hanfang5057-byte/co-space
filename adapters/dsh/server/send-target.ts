/**
 * Resolve the conversation that receives a comment batch.
 *
 * The UI normally passes the conversation the user is already in. When the
 * Space page is open without a conversation, sending must not silently fail:
 * reuse the most recently active Workspace, create the default Workspace when
 * the installation has none, and create (or reuse) a blank Session there.
 * The returned identity is the exact Session the comments were sent to, so
 * the UI can open it after a successful send.
 *
 * The declared `engines.dsh` range guarantees the session and Workspace
 * services; a missing service fails explicitly instead of degrading.
 */

const TARGET_TIMEOUT_MS = 15_000;
export interface Session {
  sessionId: string;
  updatedAt?: number;
  cwd?: string;
  blank?: boolean;
}
export interface Workspace {
  id?: string | null;
  workspaceId?: string | null;
  defaultEnvironmentId?: string | null;
  sessionIds?: string[];
  updatedAt?: string | null;
  /** Legacy DSH 0.3 shape; DSH 0.4 Workspace entities no longer carry it. */
  path?: string | null;
  title?: string | null;
}
export interface WorkspaceRegistry {
  list(): Workspace[];
  /** DSH 0.4 workspace environment store; absent on 0.3 hosts. */
  environments?: { mainDirectory(id: string): string };
}
export interface SessionController {
  list(input: Record<string, never>, signal: AbortSignal): Promise<{ items?: Session[] }>;
  state(input: { sessionId: string }, signal: AbortSignal): Promise<unknown>;
  create(input: { workspaceId?: string; sessionId?: string }): Promise<Session>;
}
export interface WorkspaceController {
  initializeDefault(signal: AbortSignal): Promise<{ workspace?: Workspace } | undefined>;
  create(input: { path: string }): Promise<{ workspace?: Workspace }>;
}
export interface SendTargetServices {
  sessionController?: SessionController;
  workspaceRegistry?: WorkspaceRegistry;
  workspaceController?: WorkspaceController;
  workingDirectory?: { defaultDirectory?: string };
}

const fail = (code: string, message: string, details?: Record<string, unknown>): never => {
  throw Object.assign(new Error(message), { code, details });
};

const workspaceIdOf = (workspace: Workspace | undefined): string | undefined =>
  workspace?.workspaceId ?? workspace?.id ?? undefined;

/** Resolve the main directory from the 0.4 environment store, falling back to legacy 0.3 workspaces. */
function workspaceMainDirectory(
  workspaceRegistry: WorkspaceRegistry,
  workspace: Workspace,
): string | null {
  if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path;
  const environmentId = workspace.defaultEnvironmentId;
  const environments = workspaceRegistry.environments;
  if (
    typeof environmentId === 'string' &&
    environmentId !== '' &&
    environments &&
    typeof environments.mainDirectory === 'function'
  ) {
    try {
      const directory = environments.mainDirectory(environmentId);
      return typeof directory === 'string' && directory !== '' ? directory : null;
    } catch {
      return null;
    }
  }
  return null;
}

const workspaceScore = (workspace: Workspace, sessionsById: Map<string, Session>): number => {
  const sessionScore = (workspace?.sessionIds ?? []).reduce((latest, id) => {
    const updatedAt = sessionsById.get(id)?.updatedAt;
    return typeof updatedAt === 'number' && Number.isFinite(updatedAt)
      ? Math.max(latest, updatedAt)
      : latest;
  }, 0);
  // Session activity decides the winner; registry timestamps only break ties
  // between Workspaces that have no known session activity.
  if (sessionScore > 0) return sessionScore;
  const workspaceTime = Date.parse(workspace?.updatedAt ?? '');
  return Number.isFinite(workspaceTime) ? workspaceTime : 0;
};

/** Pick the Workspace with the newest session activity, then the newest row. */
export function mostRecentWorkspace(
  workspaces: Workspace[] | undefined,
  sessions: Session[] | undefined,
): Workspace | undefined {
  const sessionsById = new Map((sessions ?? []).map((session) => [session.sessionId, session]));
  let selected: Workspace | undefined;
  let selectedScore = -Infinity;
  for (const workspace of workspaces ?? []) {
    const score = workspaceScore(workspace, sessionsById);
    if (score > selectedScore) {
      selected = workspace;
      selectedScore = score;
    }
  }
  return selected;
}

/** The most recent session directory, used to register a Workspace when none exists. */
export function mostRecentSessionDirectory(sessions: Session[] | undefined): string | undefined {
  return [...(sessions ?? [])]
    .filter((session) => typeof session?.cwd === 'string' && session.cwd !== '')
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0]?.cwd;
}

async function loadSessions(
  sessionController: SessionController,
  signal: AbortSignal,
): Promise<Session[]> {
  const value = await sessionController.list({}, signal);
  return Array.isArray(value?.items) ? value.items : [];
}

async function assertSessionExists(
  sessionController: SessionController,
  sessionId: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    await sessionController.state({ sessionId }, signal);
  } catch {
    fail('SESSION_UNAVAILABLE', '当前对话不可用，请重新打开文档后再发送。', {
      sessionId,
    });
  }
}

/** Create or reuse a blank Session already listed in the selected Workspace. */
async function createSessionInWorkspace(
  sessionController: SessionController,
  workspace: Workspace,
  sessions: Session[],
  excludeSessionId: string | undefined,
  forceNew: boolean | undefined,
): Promise<Session> {
  const request = { workspaceId: workspaceIdOf(workspace) };
  const blank =
    !forceNew &&
    (sessions ?? []).find(
      (session) =>
        session?.blank === true &&
        session.sessionId !== excludeSessionId &&
        (workspace.sessionIds ?? []).includes(session.sessionId),
    );
  if (blank) {
    try {
      return await sessionController.create({ ...request, sessionId: blank.sessionId });
    } catch {
      /* A stale blank is not a dead end; create a fresh Session below. */
    }
  }
  return sessionController.create(request);
}

/**
 * Resolve one send target.
 * @param {{sessionId?: string}} request - conversation explicitly selected by the caller.
 * @param {object} services - live DSH Host services for sessions and Workspaces.
 * @param {AbortSignal} [signal] - caller lifetime.
 * @returns {Promise<{sessionId: string, created: boolean, workspace?: object}>} target identity.
 */
export async function resolveSendTarget(
  {
    sessionId,
    excludeSessionId,
    forceNew,
  }: { sessionId?: string; excludeSessionId?: string; forceNew?: boolean } = {},
  services: SendTargetServices = {},
  signal?: AbortSignal,
): Promise<{ sessionId: string; created: boolean; workspace?: Workspace }> {
  const sessionController = services?.sessionController;
  const workspaceRegistry = services?.workspaceRegistry;
  const workspaceController = services?.workspaceController;
  const workingDirectory = services?.workingDirectory;
  if (!sessionController) return fail('SESSION_UNAVAILABLE', '当前对话服务不可用。');
  if (!workspaceRegistry || !workspaceController || !workingDirectory)
    return fail('SESSION_UNAVAILABLE', '当前宿主的工作区服务不可用。');

  const lifetime = signal ?? AbortSignal.timeout(TARGET_TIMEOUT_MS);
  if (typeof sessionId === 'string' && sessionId !== '') {
    await assertSessionExists(sessionController, sessionId, lifetime);
    return { sessionId, created: false };
  }

  const sessions = await loadSessions(sessionController, lifetime);
  const workspaces = workspaceRegistry.list();

  let workspace =
    (excludeSessionId &&
      workspaces.find((item) => (item.sessionIds ?? []).includes(excludeSessionId))) ||
    mostRecentWorkspace(workspaces, sessions);
  if (!workspace) {
    try {
      const initialized = await workspaceController.initializeDefault(lifetime);
      workspace = initialized?.workspace;
    } catch {
      // A failed first-use lookup falls through to the recent directory.
    }
  }

  if (!workspace) {
    // An installation can have sessions but no registered Workspace. Adopt the
    // directory those sessions already use instead of asking the user to choose.
    const path = mostRecentSessionDirectory(sessions) ?? workingDirectory.defaultDirectory;
    if (typeof path === 'string' && path !== '') {
      const created = await workspaceController.create({ path });
      workspace = created?.workspace;
    }
  }

  if (!workspace)
    return fail(
      'SESSION_UNAVAILABLE',
      '没有可用的工作区，无法新建对话。请先打开或新建一个工作区。',
    );

  try {
    const created = await createSessionInWorkspace(
      sessionController,
      workspace,
      sessions,
      excludeSessionId,
      forceNew,
    );
    if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
      fail('SESSION_UNAVAILABLE', '无法新建对话。');
    }
    if (excludeSessionId && created.sessionId === excludeSessionId)
      fail('SESSION_UNAVAILABLE', '无法创建不同于当前对话的新对话。');
    const workspacePath = workspaceMainDirectory(workspaceRegistry, workspace);
    return {
      sessionId: created.sessionId,
      created: true,
      workspace: {
        workspaceId: workspaceIdOf(workspace),
        title: workspace.title ?? null,
        path: workspacePath,
      },
    };
  } catch (error: unknown) {
    const failure = error as { code?: unknown; message?: unknown } | null;
    if (failure?.code === 'SESSION_UNAVAILABLE') throw error;
    return fail('SESSION_UNAVAILABLE', '无法新建对话：工作区不可用');
  }
}

/**
 * Build a lazy resolver for the Host plugin. Services are read at request time
 * so the UI route does not depend on activation order.
 * @param {object} ctx - Host plugin context.
 * @returns {(request?: {sessionId?: string}) => Promise<object>} resolver.
 */
export function createSendTargetResolver(ctx: { get: (name: string) => unknown }) {
  const get = (name: string) => ctx.get(name);
  return (request: { sessionId?: string; excludeSessionId?: string; forceNew?: boolean } = {}) =>
    resolveSendTarget(request, {
      sessionController: get('sessionController'),
      workspaceRegistry: get('workspaceRegistry'),
      workspaceController: get('workspaceController'),
      workingDirectory: get('workingDirectory'),
    } as SendTargetServices);
}
