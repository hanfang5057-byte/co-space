import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDshDataHome, acquireProfileOwnership } from '../../../packages/profile/index.js';
import { SqliteReviewStorage } from '../../../packages/storage-sqlite/src/review-storage.js';
import { ReviewKernel, documentSummary } from '../../../packages/review-core/index.js';
import { createHostApi } from '../../../packages/host-api/src/index.js';
import { createChangeStreamHandler } from '../../../packages/transport-http/change-stream.js';
import { ReviewChangeFeed } from '../../../packages/transport-http/change-feed.js';
import { safeErrorCode, safeFaultDomain } from '../../../packages/diagnostics/src/index.js';

export function createDshLocalSpace({home=resolveDshDataHome(),prompt,getUser,resolveTarget,diagnostics=()=>{},streamDiagnostics=diagnostics}={}) {
  let runtime=null,opening=null,disposed=false;
  const ensure=()=>{
    if(disposed)return Promise.reject(Object.assign(new Error('CoSpace plugin has been disposed'),{code:'SERVICE_UNAVAILABLE'}));
    if(runtime)return Promise.resolve(runtime);
    if(!opening)opening=Promise.resolve().then(open).catch(error=>{opening=null;throw error;});
    return opening;
  };
  const open=async()=>{
    const started=performance.now();
    let release,storage,api,events;
    try{
      release=acquireProfileOwnership(home);
      const changes=new ReviewChangeFeed();
      storage=new SqliteReviewStorage(path.join(home,'review.sqlite'),{diagnostics,onCommit:change=>changes.publishKernelChange(change)});
      const kernel=new ReviewKernel(storage,{createId:randomUUID,now:()=>new Date().toISOString()});
      await kernel.recoverInterruptedSends();
      api=createHostApi({kernel,prompt,getUser,resolveTarget});
      events=createChangeStreamHandler(changes,{diagnostics:streamDiagnostics});
      runtime={changes,storage,kernel,api,events,release};
      try{diagnostics('space.open',{outcome:'success',durationMs:Math.round(performance.now()-started)});}catch{}
      return runtime;
    }catch(error){events?.closeAll?.();api?.close?.();storage?.close();release?.();try{diagnostics(error?.code==='SERVICE_ALREADY_RUNNING'?'space.blocked':'space.open',{level:'warn',outcome:'failure',errorCode:safeErrorCode(error),faultDomain:safeFaultDomain(error),durationMs:Math.round(performance.now()-started)});}catch{}throw error;}
  };
  const invoke=(name)=>(...args)=>ensure().then(async current=>{
    const review=current.kernel;
    if(name==='listSpaces')return [{id:'personal',name:'Space'}];
    if(name==='subscribeChanges')return current.changes.subscribeChanges(args[0]);
    if(name==='getChangesAfter')return current.changes.getChangesAfter(...args);
    if(name==='getTreeSnapshot'){const tree=await review.readTree();return {...tree,documents:tree.documents.map(documentSummary)};}
    if(name==='listDocuments'||name==='getDocumentSummaries')return (await review.listDocuments()).map(documentSummary);
    if(name==='getDocumentRevision')return (await review.readDocument(args[0]))?.revision??null;
    if(name==='readDocument')return review.readReviewDocument(args[0]);
    if(name==='listSuggestions')return review.listSuggestions(args[0],args[1]);
    if(name==='deleteDocument')return review.deleteDocument(typeof args[0]==='string'?{docId:args[0]}:args[0]);
    if(name==='moveNode'||name==='deleteFolder'||name==='renameFolder')return review.mutateTree({...args[0],type:name});
    if(name==='proposeBatch')return review.proposeBatchWithComment(args[0]);
    if(name==='listComments')return (await review.readReviewDocument(args[0]))?.comments||[];
    if(name==='markInterruptedUnknown')return review.recoverInterruptedSends();
    return review[name](...args);
  });
  const space=new Proxy({}, {get:(_target,name)=>name==='close'?undefined:invoke(name)});
  const kernel=new Proxy({}, {get:(_target,name)=> (...args)=>ensure().then(current=>current.kernel[name](...args))});
  const dispatch=(...args)=>ensure().then(current=>current.api.dispatch(...args));
  const events=async(req,res)=>{try{const current=await ensure();return current.events(req,res);}catch(error){res.writeHead(503,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({error:{code:error.code||'IO_ERROR',message:'CoSpace could not open its data profile.'}}));}};
  const close=async()=>{if(disposed)return;disposed=true;const current=runtime||await opening?.catch(()=>null);runtime=null;if(!current)return;current.events.closeAll?.();current.api.close?.();current.storage.close();current.release();try{diagnostics('space.close',{outcome:'success'});}catch{}};
  return {space,kernel,dispatch,events,ensure,close};
}
