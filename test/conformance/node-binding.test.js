import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
const require=createRequire(import.meta.url);
const {openCore}=require('../../bindings/node/js/index.cjs');

test('Node-API binding loads a Rust core, isolates profiles and preserves errors',()=>{
 const root=mkdtempSync(join(tmpdir(),'cospace-node-binding-'));
 const artifact=process.platform==='darwin'?'libcospace_node_binding.dylib':process.platform==='win32'?'cospace_node_binding.dll':'libcospace_node_binding.so';
 const nativePath=join(root,'core.node');copyFileSync(resolve('target/debug',artifact),nativePath);
 const native=require(nativePath);
 const config={now:()=> '2025-01-02T03:04:05.000Z',uuid:()=> 'fixed-id'};
 const first=openCore(native,join(root,'first'),config),second=openCore(native,join(root,'second'),config);
 try {
  assert.deepEqual(first.invoke('listDocuments'),[]);
  first.invoke('createDocument',{id:'d',content:'hello 😀',operationId:'create'});
  const proposal=first.invoke('propose',{docId:'d',baseVersion:0,from:6,to:8,expected:'😀',replacement:'😃',operationId:'proposal'});
  first.invoke('decide',{docId:'d',suggestionId:proposal.id,decision:'accept',operationId:'accept'});
  assert.equal(first.invoke('readDocument',{docId:'d'}).content,'hello 😃');
  assert.deepEqual(second.invoke('listDocuments'),[]);
  assert.throws(()=>first.invoke('readDocument',{docId:'missing'}),error=>error.code==='DOCUMENT_NOT_FOUND');
  assert.throws(()=>first.invoke('saveInstructions',{scope:'invalid',content:'x',baseVersion:0,operationId:'bad'}),error=>error.code==='INVALID_INPUT'&&!Object.hasOwn(error,'details'));
  assert.throws(()=>first.invoke('createDocument',{}),error=>error.code==='INVALID_INPUT'&&Object.hasOwn(error,'details'));
  assert.equal(first.invoke('getChangesAfter',{cursor:0}).events.length,3);
  first.invoke('createDocument',{id:'surrogate',content:'before\ud800after',operationId:'surrogate-create'});
  assert.equal(first.invoke('readDocument',{docId:'surrogate'}).content,'before\ufffdafter');
  const db=new DatabaseSync(join(root,'first','review.sqlite'));
  const ids=['Z','a','A','ä','z','é','e\u0301','_','中','10','2','!','-','😀','Å','å','ß','SS'];
  try {
   const add=db.prepare("INSERT INTO space_comments(id,doc_id,quote,body,from_pos,to_pos,doc_version) VALUES(?,'d','h','body',0,1,1)");
   for(const id of ids)add.run(id);
  } finally {db.close();}
  const results=ids.map(commentId=>({commentId,suggestionIds:[]}));
  const completed=first.invoke('completeCommentProcessing',{docId:'d',operationId:'locale-parity',results});
  assert.deepEqual(completed.results.map(result=>result.commentId),[...ids].sort(new Intl.Collator().compare));
  assert.equal(first.invoke('completeCommentProcessing',{docId:'d',operationId:'locale-parity',results}).replay,true);
 }finally {first.close();second.close();rmSync(root,{recursive:true,force:true});}
 assert.throws(()=>first.invoke('listSpaces'),/closed/);
});
