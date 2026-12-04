import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDiagnostics, safeErrorCode } from '../../packages/diagnostics/src/index.js';
import adapterDeclaration from './adapter.json' with { type: 'json' };
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { createHostApi } from '../../packages/host-api/src/index.js';
import { SpaceService } from '../../packages/review-core/src/space-service.js';
import { CollaborationStore } from '../../packages/review-core/src/collaboration-store.js';
import { createHttpHandler, COSPACE_API_PATH } from '../../packages/transport-http/http-handler.js';
import { createChangeStreamHandler } from '../../packages/transport-http/change-stream.js';
import { createToolSpecs, TOOL_GUIDANCE } from '../../packages/transport-mcp/handlers.js';
import { createSendTargetResolver } from './server/send-target.js';
import { createUserResolver } from './server/user.js';
import { registerReviewCard } from './server/review-card.js';
import { toToolDefinition } from './server/native-tools.js';
import { adoptLegacyHome, resolveSpaceHome } from './server/migration.js';
import { dshSpaceResourceFor } from './client/resource-reference.js';

export const name = 'dsh-space';
/** Agent tools live on the host tool registry; the plugin is meaningless without it. */
export const inject = ['tools'];

/**
 * Data directory for CoSpace documents. `home` chooses the directory holding
 * review.sqlite; when unset the DSH data home (`$DSH_HOME/space`) is used.
 */
export const Config = z.object({
  home: z.string(),
});

export function apply(ctx, config) {
  return activate(ctx, config, (home, diagnostics) => ({ space: new SpaceService(home, { diagnostics }), collaboration: new CollaborationStore(home, { diagnostics }) }));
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
  const home = resolveSpaceHome(config);
  // One document service backs the UI API, the review card, and the agent
  // tools, so a user decision and an Agent read cannot disagree.
  lifecycleDiagnostics('service.start');
  let services;
  try { services = createServices(home, databaseDiagnostics); }
  catch (error) { lifecycleDiagnostics('service.failure', { level: 'error', outcome: 'failure', errorCode: safeErrorCode(error) }); throw error; }
  const { space, collaboration } = services;
  lifecycleDiagnostics('service.ready', { outcome: 'success' });
  ctx.effect(() => () => {
    try { collaboration.close(); } catch { /* draining best effort */ }
    try { space.close(); } catch { /* draining best effort */ }
    lifecycleDiagnostics('service.stop');
  }, 'dsh-space: document service');
  void adoptLegacyHome(ctx, config);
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
      home,
      space,
      collaboration,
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
    const events = createChangeStreamHandler(space, { runtimeId: randomUUID(), diagnostics: streamDiagnostics });
    // The handler answers exactly this path; an exact route leaves every other
    // path to the host instead of claiming the whole `/cospace-api/*` prefix.
    scope.effect(() => {
      const dispose = scope.webServer.register({ kind: 'exact', path: COSPACE_API_PATH, auth: 'required', handler });
      const disposeEvents = scope.webServer.register({ kind: 'exact', path: '/cospace-events', auth: 'required', handler: (req, res) => events(req, res) });
      return () => { events.closeAll(); disposeEvents(); dispose(); api.close(); };
    }, 'dsh-space: UI API');
  });
  registerReviewCard(ctx, { space });
}
