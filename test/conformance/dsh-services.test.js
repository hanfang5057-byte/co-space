import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {createHostApi} from '../../packages/host-api/src/index.js';
import {createToolSpecs} from '../../packages/transport-mcp/handlers.js';
const require=createRequire(import.meta.url);const {createServices}=require('../../bindings/node/js/services.cjs');

test('DSH host API and agent tools share one Rust core and preserve explicit send',async()=>{
 const root=mkdtempSync(join(tmpdir(),'cospace-dsh-rust-'));
 const artifact=process.platform==='darwin'?'libcospace_node_binding.dylib':process.platform==='win32'?'cospace_node_binding.dll':'libcospace_node_binding.so';
 const nativePath=join(root,'core.node');copyFileSync(resolve('target/debug',artifact),nativePath);const native=require(nativePath);
 const {space,collaboration}=createServices(native,join(root,'data'),{now:()=> '2025-01-02T03:04:05.000Z',uuid:()=> 'comment-1'});
 let sends=0;const api=createHostApi({home:join(root,'data'),space,collaboration,prompt:async()=>{sends++;return {accepted:false};}});
 const events=[];const unsubscribe=space.subscribeChanges(event=>events.push(event));
 try {
  const created=await api.dispatch('createDocument',{title:'测试',operationId:'create'});
  const tools=createToolSpecs(space,collaboration);
  const read=await tools.get('space_document_read').execute({id:created.id});
  assert.equal(read.content,'# 测试\n\n\n');
  const note=await api.dispatch('createComment',{docId:created.id,quote:'测试',body:'clarify',anchor:{from:2,to:4,version:0}});
  assert.equal(sends,0);
  const input={docId:created.id,commentIds:[note.id],sessionId:'session',operationId:'send'};
  assert.equal((await api.dispatch('sendComments',input)).status,'unknown');assert.equal(sends,1);
  assert.equal((await api.dispatch('sendComments',input)).status,'unknown');assert.equal(sends,1);
  const updated=await tools.get('space_document_read').execute({id:created.id});
  assert.equal(updated.comments[0].status,'unknown');
  assert.deepEqual(events.map(event=>event.kinds),[['document.created'],['comments'],['comments'],['comments']]);
 } finally {unsubscribe();api.close();collaboration.close();space.close();rmSync(root,{recursive:true,force:true});}
});

test('actual DSH registration admits a request backed by the shared Rust core',async()=>{
 const {activate}=await import('../../adapters/dsh/index.js');
 const root=mkdtempSync(join(tmpdir(),'cospace-dsh-activation-'));
 const artifact=process.platform==='darwin'?'libcospace_node_binding.dylib':process.platform==='win32'?'cospace_node_binding.dll':'libcospace_node_binding.so';
 const nativePath=join(root,'core.node');copyFileSync(resolve('target/debug',artifact),nativePath);const native=require(nativePath);
 const routes=[],tools=[],disposers=[];
 const ctx={get:()=>undefined,inject:(_deps,fn)=>fn(ctx),effect:fn=>{const dispose=fn();if(typeof dispose==='function')disposers.push(dispose);},tools:{register:value=>{tools.push(value);return ()=>{};}},systemPrompt:{section:()=>()=>{},getSectionOrder:()=>0},webServer:{register:value=>{routes.push(value);return ()=>{};}}};
 const config={home:join(root,'data')};
 try {
  activate(ctx,config,home=>createServices(native,home));
  const route=routes.find(route=>route.path==='/cospace-api');
  assert.equal(route.auth,'required');assert.equal(routes.find(route=>route.path==='/cospace-events').auth,'required');
  assert.ok(tools.some(tool=>tool.name==='space_document_read'));
  const invoke=async body=>{const req={method:'POST',url:'/cospace-api',headers:{},async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(body));}};let status,output;const res={writeHead(s){status=s;},end(b){output=b;}};await route.handler(req,res);return {status,body:JSON.parse(output)};};
  const created=await invoke({method:'createDocument',args:{title:'Rust 接入',operationId:'create'}});
  assert.equal(created.status,200);assert.equal(created.body.result.title,'Rust 接入');
  const listed=await invoke({method:'listDocuments'});assert.equal(listed.body.result[0].title,'Rust 接入');
 } finally {disposers.reverse().forEach(dispose=>dispose());rmSync(root,{recursive:true,force:true});}
});
