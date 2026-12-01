import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,statSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

test('native daemon publishes private endpoint, drains, exits and cleans up',async()=>{
 const root=mkdtempSync(join(tmpdir(),'cospace-native-daemon-'));const data=join(root,'data'),runtime=join(root,'runtime'),version=join(root,'version');
 mkdirSync(join(version,'web'),{recursive:true});writeFileSync(join(version,'web','index.html'),'<!--COSPACE_TOKEN-->');
 const env={...process.env,COSPACE_NATIVE_MANAGER:'1',COSPACE_DATA_HOME:data,COSPACE_RUNTIME_HOME:runtime,COSPACE_VERSION_HOME:version,COSPACE_PACKAGE_VERSION:'0.2.1-test'};
 const child=spawn(resolve('target/debug/daemon'),[],{env,stdio:['ignore','pipe','pipe']});const exited=once(child,'exit');let stderr='';child.stderr.on('data',b=>stderr+=b);
 try {
  const endpointPath=join(runtime,'endpoint.json');
  for(let i=0;i<250 && !existsSync(endpointPath);i++){if(child.exitCode!==null)throw new Error(`daemon exited: ${stderr}`);await delay(20);}
  assert.ok(existsSync(endpointPath),`endpoint not published: ${stderr}`);
  const endpoint=JSON.parse(readFileSync(endpointPath));const secrets=JSON.parse(readFileSync(join(runtime,'secrets.json')));
  assert.equal(endpoint.pid,child.pid);assert.equal(endpoint.protocolVersion,3);assert.equal(endpoint.version,'0.2.1-test');assert.notEqual(secrets.uiToken,secrets.rpcToken);
  if(process.platform!=='win32'){assert.equal(statSync(join(runtime,'secrets.json')).mode&0o777,0o600);assert.equal(statSync(endpointPath).mode&0o777,0o600);}
  const base=`http://${endpoint.host}:${endpoint.port}`,rpc={'content-type':'application/json','x-cospace-rpc-token':secrets.rpcToken};
  const call=async(path,body)=>{const response=await fetch(base+path,{method:'POST',headers:rpc,body:JSON.stringify(body)});return {status:response.status,body:await response.json()};};
  const health=await (await fetch(base+'/__cospace/health')).json();assert.equal(health.ready,true);assert.equal(health.protocolVersion,3);
  assert.equal((await call('/__cospace/mcp/session',{action:'open',id:'agent-session-123456'})).status,200);
  assert.equal((await call('/__cospace/control/stop',{})).status,409);
  assert.equal((await call('/__cospace/control/drain',{action:'start'})).status,200);
  assert.equal((await call('/__cospace/control/drain',{action:'finish'})).status,409);
  assert.equal((await call('/__cospace/mcp/session',{action:'close',id:'agent-session-123456'})).status,200);
  assert.equal((await call('/__cospace/control/drain',{action:'finish'})).body.result.stopping,true);
  const [code]=await exited;assert.equal(code,0,stderr);assert.equal(existsSync(endpointPath),false);assert.equal(existsSync(join(runtime,'secrets.json')),true);
 } finally {if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await exited.catch(()=>{});rmSync(root,{recursive:true,force:true});}
});

test('native daemon terminates and removes endpoint with an open event stream',async()=>{
 const root=mkdtempSync(join(tmpdir(),'cospace-native-signal-'));const runtime=join(root,'runtime'),version=join(root,'version');mkdirSync(join(version,'web'),{recursive:true});
 const child=spawn(resolve('target/debug/daemon'),[],{env:{...process.env,COSPACE_NATIVE_MANAGER:'1',COSPACE_DATA_HOME:join(root,'data'),COSPACE_RUNTIME_HOME:runtime,COSPACE_VERSION_HOME:version},stdio:['ignore','pipe','pipe']});
 const exited=once(child,'exit');
 try {
  const path=join(runtime,'endpoint.json');for(let i=0;i<250&&!existsSync(path);i++){if(child.exitCode!==null)throw new Error('daemon exited early');await delay(20);}
  assert.ok(existsSync(path));const endpoint=JSON.parse(readFileSync(path)),secrets=JSON.parse(readFileSync(join(runtime,'secrets.json'))),base=`http://${endpoint.host}:${endpoint.port}`,id='0123456789abcdef0123456789abcdef0123';
  const session=await fetch(base+'/__cospace/ui/session',{method:'POST',headers:{'content-type':'application/json','x-cospace-token':secrets.uiToken},body:JSON.stringify({action:'open',id})});assert.equal(session.status,200);
  const stream=await fetch(base+`/cospace-events?sessionId=${id}`,{headers:{'x-cospace-token':secrets.uiToken}});assert.equal(stream.status,200);
  const reader=stream.body.getReader();assert.equal((await reader.read()).done,false);
  child.kill('SIGTERM');const [code]=await Promise.race([exited,delay(3000).then(()=>{throw new Error('shutdown timed out with live event stream');})]);assert.equal(code,0);assert.equal(existsSync(path),false);await reader.cancel().catch(()=>{});
 } finally {if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exited.catch(()=>{});rmSync(root,{recursive:true,force:true});}
});
