import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REVIEW_API_METHODS, createReviewApi, validateReviewChangeEvent } from '../packages/adapter-contract/src/index.js';

test('the shared Review API validates operation names before crossing a host boundary', async () => {
  const calls=[];
  const api=createReviewApi({request:async(...args)=>{calls.push(args);return {ok:true};}});
  assert.equal(api.version,1);
  assert.deepEqual(await api.request('decide',{docId:'d',suggestionId:'s',decision:'accept',operationId:'op-1'}),{ok:true});
  assert.deepEqual(calls,[['decide',{docId:'d',suggestionId:'s',decision:'accept',operationId:'op-1'},undefined]]);
  await assert.rejects(api.request('acceptSuggestion',{}),{code:'METHOD_NOT_FOUND',faultDomain:'edge'});
  await assert.rejects(api.request('readDocument',null),{code:'INVALID_INPUT',faultDomain:'edge'});
  await assert.rejects(createReviewApi({request:async()=>({wrong:true})}).request('getTreeSnapshot',{}),{code:'INVALID_RESPONSE',faultDomain:'edge'});
  assert.ok(REVIEW_API_METHODS.includes('getTreeSnapshot'));
});

test('Review API argument and response contracts reject drift in required fields', async () => {
  const api=createReviewApi({request:async(method)=>method==='getTreeSnapshot'?{documents:[],nodes:[],treeRevision:0}:[]});
  await assert.rejects(api.request('createDocument',{title:'Untitled'}),{code:'INVALID_INPUT'});
  await assert.rejects(api.request('decide',{docId:'d',suggestionId:'s',decision:'accept',operationId:'o',extra:true}),{code:'INVALID_INPUT'});
  assert.deepEqual(await api.request('getTreeSnapshot',{}),{documents:[],nodes:[],treeRevision:0});
});

test('the shared Review API forwards only validated document and tree events', () => {
  let receive;
  const events=[];
  const api=createReviewApi({request:async()=>null,subscribeChanges:listener=>{receive=listener;return()=>{receive=null;};}});
  const stop=api.subscribeChanges(event=>events.push(event));
  receive({type:'changed',documentId:'doc-1',revision:4,cursor:8,body:'must not cross the API'});
  receive({type:'tree.changed',treeRevision:3});
  receive({type:'changed',documentId:'',revision:-1});
  receive({type:'ready',runtimeId:{private:'object'}});
  assert.deepEqual(events,[{type:'changed',documentId:'doc-1',revision:4,cursor:8},{type:'tree.changed',treeRevision:3}]);
  assert.equal(validateReviewChangeEvent({type:'reset',cursor:0,runtimeId:'runtime'}).type,'reset');
  assert.equal(validateReviewChangeEvent({type:'changed',documentId:'doc-1',deleted:'yes'}),null);
  stop();
  assert.equal(receive,null);
});
