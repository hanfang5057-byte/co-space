import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
const require=createRequire(import.meta.url);
const {openCore}=require('../../bindings/node/js/index.cjs');

test('batch isolation, title invalidation and indexed deletion remain correct',()=>{
 const root=mkdtempSync(join(tmpdir(),'cospace-audit-'));
 const artifact=process.platform==='darwin'?'libcospace_node_binding.dylib':process.platform==='win32'?'cospace_node_binding.dll':'libcospace_node_binding.so';
 const nativePath=join(root,'core.node');copyFileSync(resolve('target/debug',artifact),nativePath);
 const core=openCore(require(nativePath),join(root,'data'),{now:()=> '2025-01-01T00:00:00.000Z',uuid:()=> 'uuid'});
 try {
  for(const id of ['a','b'])core.invoke('createDocument',{id,content:'# hello',operationId:`create-${id}`});
  const item={from:2,to:7,expected:'hello',replacement:'world',operationId:'proposal'};
  for(const extra of [{docId:'b'},{baseVersion:1},{unexpected:true}]) {
   assert.throws(()=>core.invoke('proposeBatch',{docId:'a',baseVersion:0,suggestions:[{...item,...extra}]}),e=>e.code==='INVALID_INPUT');
  }
  assert.equal(core.invoke('listSuggestions',{docId:'b'}).suggestions.length,0);
  assert.equal(core.invoke('getChangesAfter',{cursor:2}).events.length,0);
  assert.equal(core.invoke('listDocuments').find(d=>d.id==='a').title,'hello');
  const list=core.invoke('listDocuments');
  assert.deepEqual(core.invoke('getDocumentSummaries'),list.map(({title,...summary})=>summary));
  core.invoke('updateContent',{docId:'a',baseVersion:0,content:'# changed',operationId:'update'});
  assert.equal(core.invoke('listDocuments').find(d=>d.id==='a').title,'changed');
  core.invoke('deleteDocument',{docId:'a'});
  core.invoke('createDocument',{id:'a',content:'# recreated',operationId:'create-again'});
  assert.equal(core.invoke('listDocuments').find(d=>d.id==='a').title,'recreated');
  const db=new DatabaseSync(join(root,'data','review.sqlite'));
  try {
   const plan=db.prepare("EXPLAIN QUERY PLAN DELETE FROM review_operations WHERE CASE WHEN json_valid(result) THEN CASE WHEN json_type(result, '$.content')='text' THEN json_extract(result, '$.id') END END = ?").all('a');
   assert.match(JSON.stringify(plan),/review_operations_document_idx/);
   db.prepare("UPDATE review_documents SET content=? WHERE id='a'").run('# external');
   assert.equal(core.invoke('listDocuments').find(d=>d.id==='a').title,'external');
   db.exec("DROP INDEX review_operations_document_idx; INSERT INTO review_operations VALUES('malformed','fingerprint','invalid json')");
  } finally {db.close();}
  core.close();
  const reopened=openCore(require(nativePath),join(root,'data'),{now:()=> '2025-01-01T00:00:00.000Z',uuid:()=> 'uuid'});
  try {
   reopened.invoke('deleteDocument',{docId:'a'});
   assert.equal(reopened.invoke('readDocument',{docId:'b'}).content,'# hello');
  } finally {reopened.close();}
 } finally {core.close();rmSync(root,{recursive:true,force:true});}
});

test('service emits committed changes once and preserves delete and replay cursors',()=>{
 const root=mkdtempSync(join(tmpdir(),'cospace-events-'));
 const artifact=process.platform==='darwin'?'libcospace_node_binding.dylib':process.platform==='win32'?'cospace_node_binding.dll':'libcospace_node_binding.so';
 const nativePath=join(root,'core.node');copyFileSync(resolve('target/debug',artifact),nativePath);
 const core=openCore(require(nativePath),join(root,'data'),{now:()=> '2025-01-01T00:00:00.000Z',uuid:()=> 'uuid'});
 try {
  const create={id:'doc',content:'# title',operationId:'create'};
  core.invoke('createDocument',create);
  core.invoke('createDocument',create);
  core.invoke('readDocument',{docId:'doc'});
  assert.throws(()=>core.invoke('updateContent',{docId:'doc',baseVersion:99,content:'wrong',operationId:'bad'}),e=>e.code==='VERSION_CONFLICT');
  assert.equal(core.invoke('getChangesAfter',{cursor:0}).events.length,1);
  const update={docId:'doc',baseVersion:0,content:'# revised',operationId:'update'};
  core.invoke('updateContent',update);
  core.invoke('updateContent',update);
  core.invoke('deleteDocument',{docId:'doc'});
  const snapshot=core.invoke('getChangesAfter',{cursor:1});
  assert.equal(snapshot.reset,false);
  assert.deepEqual(snapshot.events.map(e=>e.kinds),[['content'],['document.deleted']]);
  assert.equal(snapshot.events[1].deleted,true);
  assert.equal(snapshot.events[1].revision,null);
  assert.deepEqual(core.invoke('getChangesAfter',{cursor:snapshot.cursor}).events,[]);
 } finally {core.close();rmSync(root,{recursive:true,force:true});}
});
