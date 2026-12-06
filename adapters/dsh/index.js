import { randomUUID } from 'node:crypto';
import { createDiagnostics } from '../../packages/diagnostics/src/index.js';
import adapterDeclaration from './adapter.json' with { type: 'json' };
import z from '@deepseek-ai/schemastery';
import { createHttpHandler, COSPACE_API_PATH } from '../../packages/transport-http/http-handler.js';
import { createToolSpecs, TOOL_GUIDANCE } from '../../packages/transport-mcp/handlers.js';
import { createSendTargetResolver } from './server/send-target.js';
import { createUserResolver } from './server/user.js';
import { registerReviewCard } from './server/review-card.js';
import { toToolDefinition } from './server/native-tools.js';
import { createDshLocalSpace } from './server/local-space.js';
import { resolveDshDataHome } from '../../packages/profile/index.js';
import { dshSpaceResourceFor } from './client/resource-reference.js';

export const name='dsh-space';
export const inject=['tools'];
export const Config=z.object({home:z.string()});

/** DSH is the runtime owner. Activation only registers host surfaces; storage opens on first use. */
export function apply(ctx,config) { return activate(ctx,config); }

/** Module-local activation seam: the entry exports only the documented plugin surface. */
function activate(ctx,config={}) {
  const runtimeId=randomUUID();
  const sink=record=>ctx.logger?.[record.level]?.(JSON.stringify(record));
  const requested=Number(process.env.COSPACE_DIAGNOSTICS_DEBUG_UNTIL);
  const debugUntil=Number.isSafeInteger(requested)&&requested>Date.now()&&requested-Date.now()<=30*60000?requested:0;
  const context={sink,host:'dsh',runtimeId,appVersion:adapterDeclaration.version,debugUntil};
  const lifecycleDiagnostics=createDiagnostics({...context,component:'dsh'});
  const httpDiagnostics=createDiagnostics({...context,component:'http'});
  const streamDiagnostics=createDiagnostics({...context,component:'sse'});
  const toolDiagnostics=createDiagnostics({...context,component:'mcp'});
  const databaseDiagnostics=createDiagnostics({...context,component:'database'});
  const home=resolveDshDataHome({home:config.home});
  const runtime=createDshLocalSpace({home,prompt:request=>{
    const controller=ctx.get?.('sessionController');
    if(!controller)throw Object.assign(new Error('Session controller unavailable'),{code:'SESSION_UNAVAILABLE'});
    return controller.prompt(request,AbortSignal.timeout(30000));
  },getUser:createUserResolver(ctx),resolveTarget:createSendTargetResolver(ctx),diagnostics:databaseDiagnostics,streamDiagnostics});
  lifecycleDiagnostics('plugin.ready',{outcome:'success'});

  ctx.effect(()=>()=>{void runtime.close();lifecycleDiagnostics('plugin.stop');},'dsh-space: in-process review core');
  ctx.effect(()=>{
    const disposers=[];
    for(const [toolName,spec] of createToolSpecs(runtime.kernel,null,{documentLinkFor:dshSpaceResourceFor}))disposers.push(ctx.tools.register(toToolDefinition(toolName,spec,toolDiagnostics)));
    return()=>{for(const dispose of disposers.reverse())dispose?.();};
  },'dsh-space: agent tools');
  ctx.inject(['systemPrompt'],scope=>scope.effect(()=>scope.systemPrompt.section({name:'cospace',order:scope.systemPrompt.getSectionOrder('MCP_SERVERS'),text:TOOL_GUIDANCE}),'dsh-space: tool guidance'));
  ctx.inject(['webServer'],scope=>{
    const api={dispatch:runtime.dispatch};
    const dispatch=createHttpHandler(api,{sameOriginGuard:false,diagnostics:httpDiagnostics});
    scope.effect(()=>{
      const disposeApi=scope.webServer.register({kind:'exact',path:COSPACE_API_PATH,auth:'required',handler:(req,res,peer)=>dispatch(req,res,peer)});
      const disposeEvents=scope.webServer.register({kind:'exact',path:'/cospace-events',auth:'required',handler:runtime.events});
      return()=>{disposeEvents();disposeApi();};
    },'dsh-space: admitted review routes');
  });
  registerReviewCard(ctx,{space:runtime.kernel});
  return runtime;
}
