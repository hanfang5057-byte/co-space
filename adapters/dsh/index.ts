import { createId } from '@cospace/id';
import { createDiagnostics } from '../../packages/diagnostics/src/index.ts';
import adapterDeclaration from './adapter.json' with { type: 'json' };
import z from '@deepseek-ai/schemastery';
import {
  createHttpHandler,
  COSPACE_API_PATH,
  COSPACE_EVENTS_PATH,
} from '../../packages/transport-http/http-handler.ts';
import type { HttpRequest, HttpResponse } from '../../packages/transport-http/http-handler.ts';
import type {
  ChangeStreamRequest,
  ChangeStreamResponse,
} from '../../packages/transport-http/change-stream.ts';
import { TOOL_GUIDANCE } from '../../packages/agent-contract/src/index.ts';
import { createToolSpecs } from '../../packages/transport-mcp/handlers.ts';
import { createSendTargetResolver } from './server/send-target.ts';
import { createUserResolver } from './server/user.ts';
import { registerReviewCard } from './server/review-card.ts';
import type { ReviewCardScope } from './server/review-card.ts';
import { toToolDefinition } from './server/native-tools.ts';
import { createDshLocalSpace } from './server/local-space.ts';
import { describeDataHome, resolveDshDataHomeDetails } from '../../packages/profile/index.ts';
import { dshSpaceResourceFor } from './client/resource-reference.ts';

export const name = 'dsh-space';
export const inject = ['tools'];
export const Config = z.object({ home: z.string() });
interface DshConfig {
  home?: string;
}
interface PromptScope {
  effect(callback: () => void | (() => void), label: string): void;
  systemPrompt: {
    section(options: { name: string; order: number; text: string }): unknown;
    getSectionOrder(name: string): number;
  };
}
interface WebScope {
  effect(callback: () => void | (() => void), label: string): void;
  webServer: {
    register(options: {
      kind: 'exact';
      path: string;
      auth: 'required';
      handler:
        | ((request: HttpRequest, response: HttpResponse, peer?: unknown) => Promise<void>)
        | ((request: ChangeStreamRequest, response: ChangeStreamResponse) => Promise<void>);
    }): () => void;
  };
}
export interface DshContext {
  logger?: Record<string, ((message: string) => void) | undefined>;
  get?(
    name: string,
  ): { prompt(request: unknown, signal: AbortSignal): Promise<{ accepted?: boolean }> } | undefined;
  effect(callback: () => void | (() => void), label: string): void;
  tools: { register(definition: unknown): () => void };
  inject(names: ['systemPrompt'], callback: (scope: PromptScope) => void): void;
  inject(names: ['webServer'], callback: (scope: WebScope) => void): void;
  inject(names: ['actionCards'], callback: (scope: ReviewCardScope) => void): void;
}

/**
 * Whether the Host-admitted peer may use the owner-scoped review profile.
 *
 * DSH fixes a peer's identity when it creates the connection, and the stock
 * web, desktop, and remote connections are owners. A carrier without host
 * admission passes no peer; an admitted non-owner peer must not read or change
 * the local owner's documents.
 * @param peer - trailing argument the Host passes to a `webServer.register` handler.
 * @returns Whether the request may use the review profile.
 */
function mayUseOwnerProfile(peer: unknown): boolean {
  if (peer === null || typeof peer !== 'object' || !('principal' in peer)) return true;
  const principal = (peer as { principal?: unknown }).principal;
  return (
    principal !== null &&
    typeof principal === 'object' &&
    'kind' in principal &&
    principal.kind === 'owner'
  );
}

/** DSH is the runtime owner. Activation only registers host surfaces; storage opens on first use. */
export function apply(ctx: DshContext, config: DshConfig): ReturnType<typeof createDshLocalSpace> {
  return activate(ctx, config);
}

/** Module-local activation seam: the entry exports only the documented plugin surface. */
function activate(ctx: DshContext, config: DshConfig = {}): ReturnType<typeof createDshLocalSpace> {
  const runtimeId = createId();
  const sink = (record: { level: string; [key: string]: unknown }) =>
    ctx.logger?.[record.level]?.(JSON.stringify(record));
  const requested = Number(process.env.COSPACE_DIAGNOSTICS_DEBUG_UNTIL);
  const debugUntil =
    Number.isSafeInteger(requested) &&
    requested > Date.now() &&
    requested - Date.now() <= 30 * 60000
      ? requested
      : 0;
  const context = {
    sink,
    host: 'dsh',
    runtimeId,
    appVersion: adapterDeclaration.version,
    debugUntil,
  };
  const lifecycleDiagnostics = createDiagnostics({ ...context, component: 'dsh' });
  const httpDiagnostics = createDiagnostics({ ...context, component: 'http' });
  const streamDiagnostics = createDiagnostics({ ...context, component: 'sse' });
  const toolDiagnostics = createDiagnostics({ ...context, component: 'mcp' });
  const databaseDiagnostics = createDiagnostics({ ...context, component: 'database' });
  const homeDetails = resolveDshDataHomeDetails(config.home ? { home: config.home } : {});
  const home = homeDetails.directory;
  // Record which input chose the profile without recording the path. A stale
  // override is how a workspace ends up opening another profile's database,
  // and this line is what makes that visible instead of silent.
  const homeSummary = describeDataHome(homeDetails);
  lifecycleDiagnostics('profile.home', {
    profileId: homeSummary.profileId,
    profileSource: homeSummary.source,
    profileLocation: homeSummary.outsideHome ? 'outside-home' : 'inside-home',
    profilePresence: homeSummary.exists ? 'present' : 'missing',
    ...(homeSummary.overridden && homeSummary.outsideHome ? { level: 'warn' } : {}),
  });
  const runtime = createDshLocalSpace({
    home,
    prompt: (request) => {
      const controller = ctx.get?.('sessionController');
      if (!controller)
        throw Object.assign(new Error('Session controller unavailable'), {
          code: 'SESSION_UNAVAILABLE',
        });
      return controller.prompt(request, AbortSignal.timeout(30000));
    },
    getUser: createUserResolver(ctx),
    resolveTarget: createSendTargetResolver(ctx),
    diagnostics: databaseDiagnostics,
    streamDiagnostics,
  });
  lifecycleDiagnostics('plugin.ready', { outcome: 'success' });

  ctx.effect(
    () => () => {
      void runtime.close();
      lifecycleDiagnostics('plugin.stop');
    },
    'dsh-space: in-process review core',
  );
  ctx.effect(() => {
    const disposers: Array<() => void> = [];
    for (const [toolName, spec] of createToolSpecs(runtime.kernel, null, {
      documentLinkFor: dshSpaceResourceFor,
    }))
      disposers.push(ctx.tools.register(toToolDefinition(toolName, spec, toolDiagnostics)));
    return () => {
      for (const dispose of disposers.reverse()) dispose?.();
    };
  }, 'dsh-space: agent tools');
  ctx.inject(['systemPrompt'], (scope) =>
    scope.effect(() => {
      scope.systemPrompt.section({
        name: 'cospace',
        order: scope.systemPrompt.getSectionOrder('MCP_SERVERS'),
        text: TOOL_GUIDANCE,
      });
    }, 'dsh-space: tool guidance'),
  );
  ctx.inject(['webServer'], (scope) => {
    const api = {
      dispatch: (method: string, args: Record<string, unknown>, peer?: unknown) => {
        // Account reads degrade to `null` for a non-owner peer; every other
        // method reads or changes the owner's review profile.
        if (method !== 'getUser' && !mayUseOwnerProfile(peer))
          return Promise.reject(
            Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', faultDomain: 'edge' }),
          );
        const dispatchReview = runtime.dispatch as unknown as (
          name: string,
          values: Record<string, unknown>,
          admittedPeer?: unknown,
        ) => Promise<unknown>;
        return dispatchReview(method, args, peer);
      },
    };
    const dispatch = createHttpHandler(api, {
      sameOriginGuard: false,
      diagnostics: httpDiagnostics,
    });
    const forbidden = (res: {
      writeHead(status: number, headers?: Record<string, string>): unknown;
      end(body?: string): unknown;
    }) => {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Forbidden' } }));
    };
    scope.effect(() => {
      const disposeApi = scope.webServer.register({
        kind: 'exact',
        path: COSPACE_API_PATH,
        auth: 'required',
        handler: dispatch,
      });
      const disposeEvents = scope.webServer.register({
        kind: 'exact',
        path: COSPACE_EVENTS_PATH,
        auth: 'required',
        handler: async (req: ChangeStreamRequest, res: ChangeStreamResponse, peer?: unknown) => {
          if (!mayUseOwnerProfile(peer)) {
            forbidden(res);
            return;
          }
          await runtime.events(req, res);
        },
      });
      return () => {
        disposeEvents();
        disposeApi();
      };
    }, 'dsh-space: admitted review routes');
  });
  registerReviewCard(ctx, {
    space: runtime.kernel as unknown as {
      decideBatch: (
        decisions: Array<{
          docId: string;
          suggestionId: string | number;
          decision: 'accept';
          operationId: string;
        }>,
      ) => unknown;
    },
  });
  return runtime;
}
