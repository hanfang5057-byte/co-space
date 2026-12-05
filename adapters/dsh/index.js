import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDiagnostics, safeErrorCode } from '../../packages/diagnostics/src/index.js';
import adapterDeclaration from './adapter.json' with { type: 'json' };
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { createHostApi } from '../../packages/host-api/src/index.js';
import { createHttpHandler, COSPACE_API_PATH } from '../../packages/transport-http/http-handler.js';
import { createToolSpecs, TOOL_GUIDANCE } from '../../packages/transport-mcp/handlers.js';
import { createSendTargetResolver } from './server/send-target.js';
import { createUserResolver } from './server/user.js';
import { registerReviewCard } from './server/review-card.js';
import { toToolDefinition } from './server/native-tools.js';
import { createDshRemoteServices } from './server/local-server-client.js';
import { dshSpaceResourceFor } from './client/resource-reference.js';

export const name = 'dsh-space';
/** Agent tools live on the host tool registry; the plugin is meaningless without it. */
export const inject = ['tools'];

/**
 * Retained for compatibility with old plugin settings; it no longer selects
 * the active database. Use `scripts/migrate-data.mjs --from dsh --source` to
 * import that legacy location into the shared Local Server profile.
 */
export const Config = z.object({
  home: z.string(),
});

export function apply(ctx, config) {
  // The shared service client reuses the host lifecycle logger, so daemon start,
  // reuse and version skew show up in DSH diagnostics instead of staying silent.
  return activate(ctx, config, (home, database, lifecycle) => createDshRemoteServices({ diagnostics: lifecycle }));
}

// The service factory keeps host registration testable without duplicating
// DSH capabilities or depending on a particular native module loader.
export function activate(ctx, config, createServices) {
  const runtimeId = randomUUID();
  const sink = record => { ctx.logger?.[record.level]?.(JSON.stringify(record)); };
  const requestedDebugUntil = Number(process.env.COSPACE_DIAGNOSTICS_DEBUG_UNTIL);
  const debugUntil = Number.isSafeInteger(requestedDebugUntil) && requestedDebugUntil > Date.now() && requestedDebugUntil - Date.now() <= 30 * 60000 ? requestedDebugUntil : 0;
  const context = { sink, host: 'dsh', runtimeId, appVersion: adapterDeclaration.version, debugUntil };
  const lifecycleDiagnostics = createDiagnostics({ ...context, component: 'dsh' });
  const diagnostics = createDiagnostics({ ...context, component: 'http' });
  const streamDiagnostics = createDiagnostics({ ...context, component: 'sse' });
  const toolDiagnostics = createDiagnostics({ ...context, component: 'mcp' });
  const databaseDiagnostics = createDiagnostics({ ...context, component: 'database' });
  // Review state is owned by the shared Local Server daemon. DSH supplies the
  // host integration and reaches the daemon through its authenticated RPC.
  lifecycleDiagnostics('service.start');
  let services;
  try { services = createServices(config?.home, databaseDiagnostics, lifecycleDiagnostics); }
  catch (error) { lifecycleDiagnostics('service.failure', { level: 'error', outcome: 'failure', errorCode: safeErrorCode(error) }); throw error; }
  const { space, collaboration } = services;
  lifecycleDiagnostics('service.ready', { outcome: 'success' });
  // Preflight the shared daemon: a plugin update that has not been followed by
  // a service replacement shows up in host diagnostics before the first
  // document request fails, instead of surfacing as an opaque error.
  const preflight = services.service?.status?.();
  if (preflight) void Promise.resolve(preflight).then(state => {
    if (!state || typeof state !== 'object') return;
    lifecycleDiagnostics('service.preflight', {
      outcome: state.protocolBlocked || state.dataLayoutBlocked || state.pluginBehind || state.migrationRequired ? 'rejected' : 'success',
      ...(state.protocolBlocked ? { errorCode: 'LOCAL_SERVER_PROTOCOL_MISMATCH' }
        : state.dataLayoutBlocked ? { errorCode: 'DATA_LAYOUT_MISMATCH' }
        : state.pluginBehind ? { errorCode: 'PLUGIN_UPGRADE_REQUIRED' }
        : state.migrationRequired ? { errorCode: 'DATA_LAYOUT_MIGRATION_REQUIRED' }
        : state.relation === 'host-ahead' ? { errorCode: 'LOCAL_SERVER_VERSION_MISMATCH' }
        : {}),
      ...(state.running ? { count: (state.activeMcpClients || 0) + (state.activeUiSessions || 0) } : {}),
      ...(typeof state.protocolVersion === 'number' ? { protocolVersion: state.protocolVersion } : {}),
      ...(state.buildId ? { buildId: state.buildId } : {}),
      ...(state.mode === 'dev' || state.mode === 'prod' ? { mode: state.mode } : {}),
    });
  }).catch(() => {});
  ctx.effect(() => () => { services.close?.(); lifecycleDiagnostics('service.stop'); }, 'dsh-space: shared service client');
  // Agent tools register synchronously at activation: the review page can rely
  // on their availability without a readiness probe.
  ctx.effect(() => {
    const disposers = [];
    for (const [toolName, spec] of createToolSpecs(space, collaboration, { documentLinkFor: dshSpaceResourceFor })) {
      disposers.push(ctx.tools.register(toToolDefinition(toolName, spec, toolDiagnostics)));
    }
    return () => { for (const dispose of disposers.reverse()) dispose?.(); };
  }, 'dsh-space: agent tools');
  ctx.inject(['systemPrompt'], scope => {
    scope.effect(() => scope.systemPrompt.section({
      name: 'cospace',
      order: scope.systemPrompt.getSectionOrder('MCP_SERVERS'),
      text: TOOL_GUIDANCE,
    }), 'dsh-space: tool guidance');
  });
  ctx.inject(['webServer'], scope => {
  const api = createHostApi({
      space,
      collaboration,
      service: services.service,
      markInterrupted: false,
      prompt: async request => {
        const controller = scope.get('sessionController');
        if (!controller) throw new Error('Session controller unavailable');
        return controller.prompt(request, AbortSignal.timeout(30000));
      },
      getUser: createUserResolver(ctx),
      resolveTarget: createSendTargetResolver(ctx),
    });
    // The host owns admission. A `required` route (the default) applies the
    // Host/Origin source check and the browser credential before this handler
    // runs, passes the admitted Peer as the trailing argument, and fails closed
    // with 503 when no authentication provider can decide.
    // `sameOriginGuard:false` keeps admission one-sided: the handler must never
    // re-decide what the host already admitted, so an https or proxied DSH
    // deployment cannot be 403-ed by a same-origin comparison in the handler.
    const dispatch = createHttpHandler(api, { sameOriginGuard: false, diagnostics });
    // Forward the admitted Peer: the API needs it to attribute the caller
    // (for example to keep the owner's account profile owner-only) and must
    // never re-decide the admission the Host already made.
    const handler = (req, res, peer) => dispatch(req, res, peer);
    // The handler answers exactly this path; an exact route leaves every other
    // path to the host instead of claiming the whole `/cospace-api/*` prefix.
    scope.effect(() => {
      const dispose = scope.webServer.register({ kind: 'exact', path: COSPACE_API_PATH, auth: 'required', handler });
      const disposeEvents = scope.webServer.register({ kind: 'exact', path: '/cospace-events', auth: 'required', handler: (req, res) => services.forwardEvents(req, res) });
      const disposeSession = scope.webServer.register({ kind: 'exact', path: '/cospace-session', auth: 'required', handler: (req, res, peer) => services.forwardPageSession(req, res, peer) });
      return () => { disposeSession(); disposeEvents(); dispose(); api.close(); };
    }, 'dsh-space: UI API');
  });
  registerReviewCard(ctx, { space });
}
