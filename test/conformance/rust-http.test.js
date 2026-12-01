import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {request as httpRequest} from 'node:http';

test('Rust HTTP loopback enforces admission, routes UI/MCP and drains sessions',async()=>{
 const root=mkdtempSync(join(tmpdir(),'cospace-native-http-'));
 const web=join(root,'web');mkdirSync(web);writeFileSync(join(web,'index.html'),'<!doctype html><!--COSPACE_TOKEN-->');writeFileSync(join(web,'app.js'),'app');writeFileSync(join(web,'app.css'),'css');
 const child=spawn(resolve('target/debug/http_conformance'),[join(root,'data'),web],{stdio:['ignore','pipe','pipe']});
 const exited=once(child,'exit');
 let errors='';child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>errors+=chunk);
 const lines=createInterface({input:child.stdout});
 try {
  const [address]=await once(lines,'line');const base=`http://${address}`;
  const call=async(path,body,headers={})=>{const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};};
  const rpc={'x-cospace-rpc-token':'test-rpc-token'},ui={'x-cospace-token':'test-ui-token'};
  assert.equal((await fetch(base+'/__cospace/health')).status,200);
  const page=await fetch(base+'/');assert.equal(page.status,200);const html=await page.text();assert.match(html,/window.__COSPACE_LOCAL_TOKEN__="test-ui-token"/);const autoSession=html.match(/window.__COSPACE_UI_SESSION_ID__="([a-f0-9]{36})"/)[1];
  assert.equal(await (await fetch(base+'/app.js')).text(),'app');assert.equal(await (await fetch(base+'/app.css')).text(),'css');
  assert.equal((await call('/__cospace/ui/session',{action:'close',id:autoSession},ui)).status,200);

  assert.equal((await call('/__cospace/mcp/rpc',{method:'readDocument',args:{id:'d'}})).status,403);
  assert.equal((await call('/__cospace/mcp/rpc',{method:'readDocument',args:{id:'d'}},{...rpc,origin:'https://evil.example'})).status,403);
  assert.equal((await call('/cospace-api',{method:'listDocuments'},ui)).status,200);
  const invalidInstructions=await call('/cospace-api',{method:'saveInstructions',args:{scope:'invalid',content:'x',baseVersion:0,operationId:'bad'}},ui);
  assert.equal(invalidInstructions.status,400);assert.equal(invalidInstructions.body.error.code,'INVALID_INPUT');assert.equal(Object.hasOwn(invalidInstructions.body.error,'details'),false);
  const invalidDocument=await call('/cospace-api',{method:'createComment',args:{}},ui);
  assert.equal(invalidDocument.status,400);assert.deepEqual(invalidDocument.body.error.details,{});
  const badHost=await new Promise((resolve,reject)=>{const request=httpRequest(base+'/cospace-api',{method:'POST',headers:{host:'evil.example','content-type':'application/json',...ui}},response=>{response.resume();resolve(response.statusCode);});request.on('error',reject);request.end(JSON.stringify({method:'listDocuments'}));});
  assert.equal(badHost,403);
  const created=await call('/cospace-api',{method:'createDocument',args:{title:'测试',operationId:'create'}},ui);assert.equal(created.status,200);
  const id=created.body.result.id;
  const result=await call('/__cospace/mcp/rpc',{method:'readDocument',args:{id}},rpc);assert.equal(result.body.result.content,'# 测试\n\n\n');
  const denied=await call('/__cospace/mcp/rpc',{method:'decide',args:{}},rpc);assert.equal(denied.body.error.code,'METHOD_NOT_FOUND');
  const session='0123456789abcdef0123456789abcdef0123';
  assert.equal((await call('/__cospace/ui/session',{action:'open',id:session},ui)).body.result.activeUiSessions,1);
  const stream=await fetch(base+`/cospace-events?sessionId=${session}&after=0`,{headers:ui});assert.equal(stream.status,200);
  const reader=stream.body.getReader();const decoder=new TextDecoder();let received='';
  const readUntil=async pattern=>{while(!pattern.test(received)){const {value,done}=await reader.read();if(done)throw new Error(`event stream closed: ${received}`);received+=decoder.decode(value,{stream:true});}};
  await readUntil(/event: ready[\s\S]*event: document.changed/);assert.match(received,/doc-create/);
  await call('/cospace-api',{method:'createDocument',args:{title:'Second',operationId:'second'}},ui);
  await readUntil(/doc-second/);await reader.cancel();
  const resetResponse=await fetch(base+`/cospace-events?sessionId=${session}&after=999`,{headers:ui});const resetReader=resetResponse.body.getReader();let resetText='';
  while(!/event: reset/.test(resetText)){const {value,done}=await resetReader.read();if(done)throw new Error('reset stream closed');resetText+=decoder.decode(value,{stream:true});}
  assert.match(resetText,/event: ready[\s\S]*event: reset/);await resetReader.cancel();
  assert.equal((await fetch(base+'/cospace-events?sessionId=missing',{headers:ui})).status,403);


  assert.equal((await call('/__cospace/mcp/session',{action:'open',id:'mcp-123456789012'},rpc)).body.result.activeMcpClients,1);
  const draining=await call('/__cospace/control/drain',{action:'start'},rpc);assert.equal(draining.body.result.draining,true);
  assert.equal((await fetch(base+'/')).status,503);assert.equal((await fetch(base+`/cospace-events?sessionId=${session}`,{headers:ui})).status,503);
  assert.equal((await call('/__cospace/mcp/session',{action:'open',id:'mcp-new-123456789'},rpc)).status,503);
  assert.equal((await call('/__cospace/control/drain',{action:'finish'},rpc)).body.error.code,'SERVICE_BUSY');
  assert.equal((await call('/__cospace/ui/session',{action:'close',id:session},ui)).status,200);
  assert.equal((await call('/__cospace/mcp/session',{action:'close',id:'mcp-123456789012'},rpc)).status,200);
  const drained=await call('/__cospace/control/drain',{action:'status'},rpc);assert.equal(drained.body.result.activeMcpClients,0);assert.equal(drained.body.result.activeUiSessions,0);
  const finished=await call('/__cospace/control/drain',{action:'finish'},rpc);assert.equal(finished.body.result.stopping,true);const [exitCode]=await exited;assert.equal(exitCode,0);
 } finally {lines.close();if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await exited.catch(()=>{});rmSync(root,{recursive:true,force:true});}
 assert.equal(errors,'');
});

test('event cursors from a previous daemon do not skip events after restart',async()=>{
 const root=mkdtempSync(join(tmpdir(),'cospace-event-restart-'));
 const web=join(root,'web');mkdirSync(web);writeFileSync(join(web,'index.html'),'<!--COSPACE_TOKEN-->');
 let child,exited,lines;
 const start=async()=>{
  child=spawn(resolve('target/debug/http_conformance'),[join(root,'data'),web],{stdio:['ignore','pipe','pipe']});
  exited=once(child,'exit');lines=createInterface({input:child.stdout});const [address]=await once(lines,'line');return `http://${address}`;
 };
 const stop=async()=>{lines.close();if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await exited;};
 const ui={'content-type':'application/json','x-cospace-token':'test-ui-token'};
 const post=async(base,path,body)=>{const response=await fetch(base+path,{method:'POST',headers:ui,body:JSON.stringify(body)});assert.equal(response.status,200);return response.json();};
 const session='0123456789abcdef0123456789abcdef0123';
 const events=async(base,query)=>{
  const response=await fetch(base+`/cospace-events?sessionId=${session}&${query}`,{headers:ui,signal:AbortSignal.timeout(3000)});
  assert.equal(response.status,200);const reader=response.body.getReader(),decoder=new TextDecoder();let text='';
  try {while((text.match(/event: document\.changed/g)||[]).length<2){const {value,done}=await reader.read();if(done)throw new Error('event stream ended early');text+=decoder.decode(value,{stream:true});}}
  finally {await reader.cancel().catch(()=>{});}
  const frames=text.split('\n\n').filter(Boolean).map(frame=>({event:frame.match(/^event: (.+)$/m)?.[1],data:JSON.parse(frame.match(/^data: (.+)$/m)?.[1]||'{}')}));
  return {ready:frames.find(frame=>frame.event==='ready').data,changes:frames.filter(frame=>frame.event==='document.changed')};
 };
 try {
  const first=await start();await post(first,'/__cospace/ui/session',{id:session,action:'open'});
  for(const title of ['first-a','first-b'])await post(first,'/cospace-api',{method:'createDocument',args:{title,operationId:title}});
  const before=await events(first,'after=0');assert.equal(before.changes.length,2);await stop();
  const second=await start();await post(second,'/__cospace/ui/session',{id:session,action:'open'});
  for(const title of ['second-a','second-b'])await post(second,'/cospace-api',{method:'createDocument',args:{title,operationId:title}});
  const after=await events(second,`after=2&runtimeId=${encodeURIComponent(before.ready.runtimeId)}`);
  assert.notEqual(after.ready.runtimeId,before.ready.runtimeId);assert.equal(after.ready.cursor,0);
  assert.deepEqual(after.changes.map(frame=>frame.data.documentId),['doc-second-a','doc-second-b']);
 } finally {if(child&&child.exitCode===null&&child.signalCode===null)await stop();rmSync(root,{recursive:true,force:true});}
});
