import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {createTestHostApi as createHostApi} from './support/node-host-api.js';
import {createHttpHandler} from '../packages/transport-http/http-handler.js';
import {SpaceService} from './support/node-services.js';

test('host comment bridge requires explicit action and treats unconfirmed receipt as unknown',async()=>{
 const home=mkdtempSync(path.join(tmpdir(),'space-host-'));let sent=[];
 const host=createHostApi({home,prompt:async req=>{sent.push(req);return {accepted:false};}});
 try {
   const created=await host.dispatch('createDocument',{content:'abcd',operationId:'create'});
   const note=await host.dispatch('createComment',{docId:created.id,quote:'ab',body:'clarify',anchor:{from:0,to:2,version:0}});
   assert.equal(sent.length,0);
   const payload={docId:created.id,sessionId:'session-1',commentIds:[note.id],operationId:'send-1'};
   assert.equal((await host.dispatch('sendComments',payload)).status,'unknown');
   assert.equal(sent.length,1);assert.equal(sent[0].sessionId,'session-1');assert.ok(sent[0].content[0].text.startsWith(`space:${created.id}\n`));assert.match(sent[0].content[0].text,/space_document_read/);assert.match(sent[0].content[0].text,/space_suggest_batch/);assert.doesNotMatch(sent[0].content[0].text,/clarify/);assert.match(sent[0].content[0].text,new RegExp(note.id));
   assert.equal((await host.dispatch('sendComments',payload)).status,'unknown');assert.equal(sent.length,1);
 } finally {host.close();rmSync(home,{recursive:true,force:true});}
});

test('HTTP route uses actual service and blocks unknown methods',async()=>{
 const home=mkdtempSync(path.join(tmpdir(),'space-http-'));const host=createHostApi({home,prompt:async()=>({accepted:true})});
 try {
   const handler=createHttpHandler(host);
   const invoke=async(method,body)=>{
     let output='',status;
     const req={method,async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(body));}};
     const res={writeHead(code){status=code;},end(value){output=value;}};
     await handler(req,res);
     return {status,body:JSON.parse(output)};
   };
   assert.deepEqual((await invoke('POST',{method:'listDocuments'})).body.result,[]);
   const error=await invoke('POST',{method:'writeDocument'});assert.equal(error.status,400);assert.equal(error.body.error.code,'METHOD_NOT_FOUND');
   // A stale host must be diagnosable: the rejected method is named, but only
   // after re-validation, so arbitrary input never reaches the response.
   assert.equal(error.body.error.details.method,'writeDocument');
   const hostile=await invoke('POST',{method:'write document /etc/passwd'});assert.equal(hostile.body.error.code,'METHOD_NOT_FOUND');assert.equal(hostile.body.error.details,undefined);
   assert.equal((await invoke('GET',{})).status,405);
 } finally {host.close();rmSync(home,{recursive:true,force:true});}
});

test('the shared handler guards same-origin by default and can leave admission to a host',async()=>{
  const home=mkdtempSync(path.join(tmpdir(),'space-origin-'));const host=createHostApi({home,prompt:async()=>({accepted:true})});
  const invoke=async(handler,headers)=>{
    let output='',status;
    const req={method:'POST',url:'/cospace-api',headers,async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({method:'listDocuments'}));}};
    const res={writeHead(code){status=code;},end(value){output=value;}};
    await handler(req,res);
    return {status,body:output?JSON.parse(output):null};
  };
  try {
    // Carriers without host admission keep the origin guard.
    const guarded=createHttpHandler(host);
    assert.equal((await invoke(guarded,{origin:'https://attacker.example',host:'127.0.0.1:43127'})).status,403);
    assert.equal((await invoke(guarded,{origin:'http://127.0.0.1:43127',host:'127.0.0.1:43127'})).status,200);
    assert.equal((await invoke(guarded,{})).status,200);
    // A host-admitted route opts out so the handler never re-decides admission.
    const open=createHttpHandler(host,{sameOriginGuard:false});
    assert.equal((await invoke(open,{origin:'https://space.example',host:'proxy.example'})).status,200);
  } finally {host.close();rmSync(home,{recursive:true,force:true});}
});

test('UI creates an untitled document with an empty body and replays its operation',async()=>{
 const home=mkdtempSync(path.join(tmpdir(),'space-create-'));
 const host=createHostApi({home,prompt:async()=>({accepted:true})});
 try {
   const first=await host.dispatch('createDocument',{title:'未命名文档',operationId:'ui-create-1'});
   assert.match(first.id,/^[0-9a-f]{8}-[0-9a-f-]{27}$/i);assert.equal(first.title,'未命名文档');
   const list=await host.dispatch('listDocuments');assert.equal(list.length,1);assert.equal(list[0].title,'未命名文档');
   const doc=await host.dispatch('readDocument',{docId:first.id});
   assert.equal(doc.content,'# 未命名文档\n\n\n');
   const again=await host.dispatch('createDocument',{title:'未命名文档',operationId:'ui-create-1'});
   assert.equal(again.id,first.id);assert.equal((await host.dispatch('listDocuments')).length,1);
   const second=await host.dispatch('createDocument',{title:'未命名文档',operationId:'ui-create-2'});
   assert.notEqual(second.id,first.id);assert.equal((await host.dispatch('listDocuments')).length,2);
   await assert.rejects(host.dispatch('createDocument',{title:'  ',operationId:'ui-create-empty'}),{code:'INVALID_INPUT'});
 } finally {host.close();rmSync(home,{recursive:true,force:true});}
});

test('host folder creation ignores caller IDs and replays by operation ID',async()=>{
 const home=mkdtempSync(path.join(tmpdir(),'space-folder-host-'));
 const host=createHostApi({home,prompt:async()=>({accepted:true})});
 try {
   const first=await host.dispatch('createFolder',{id:'caller-chosen-folder',name:'Plans',parentId:null,baseTreeRevision:0,operationId:'folder-host-create'});
   assert.match(first.id,/^folder-[0-9a-f-]{36}$/);
   assert.notEqual(first.id,'caller-chosen-folder');
   const replay=await host.dispatch('createFolder',{id:'different-caller-id',name:'Plans',parentId:null,baseTreeRevision:0,operationId:'folder-host-create'});
   assert.equal(replay.id,first.id);
   assert.equal((await host.dispatch('getTreeSnapshot')).nodes.filter(node=>node.kind==='folder').length,1);
   await assert.rejects(host.dispatch('createFolder',{name:'Other',parentId:null,baseTreeRevision:0,operationId:'folder-host-create'}),{code:'OPERATION_ID_CONFLICT'});
 } finally {host.close();rmSync(home,{recursive:true,force:true});}
});

test('client bundle registers Space panel, picker action, and reference serialization',async()=>{
 const {readFile}=await import('node:fs/promises');const vm=await import('node:vm');
 const bundle=await readFile(new URL('../adapters/dsh/client.js',import.meta.url),'utf8');let descriptor;
 const created=[];
 const context={window:{__ModuleLoader__:{load:value=>{descriptor=value}}},document:{createElement:()=>{const element={dataset:{},remove(){}};created.push(element);return element;},documentElement:{style:{}},body:{style:{}},head:{append:()=>{}}},console};
 vm.runInNewContext(bundle,context);
 const react={createContext(){return {}},forwardRef(fn){return fn},createElement(){},useCallback(){},useEffect(){},useMemo(){},useRef(){},useState(){},useSyncExternalStore(){}};
 const plugin=descriptor.factory(name=>name==='react'?react:name==='react/jsx-runtime'?{jsx(){},jsxs(){}}:{});
 const registrations=[],sources=[],commands=[],rules=[],tabTypes=[],opened=[],cardBodies=[];
 const ctx={uiSession:{adapter:{current:{}}},actionCards:{register:descriptor=>{cardBodies.push(descriptor);return ()=>{}}},sidebarRight:{openResource:address=>{opened.push(address)}},sidebarRightTabs:{register:definition=>{tabTypes.push(definition);return ()=>{}}},uiConversation:{userText:{register:rule=>{rules.push(rule);return ()=>{}}}},slots:{inject:(_name,fn)=>fn(),register:(options,component)=>{registrations.push({options,component});return ()=>{}}},inputTriggers:{registerSource:source=>{sources.push(source);return ()=>{}}},commandUi:{register:command=>{commands.push(command);return ()=>{}}},locale:{bind:()=>key=>key,register:()=>()=>{}},sessions:{},conversation:{},get:()=>undefined,inject:(_deps,fn)=>fn(ctx),effect:fn=>fn()};
 plugin.apply(ctx);
 assert.ok(created.some(element=>element.dataset.cospace==='theme'),'the client entry owns its stylesheet');
 assert.ok(registrations.some(x=>x.options.name==='main'&&x.options.key==='spaces'));
 assert.ok(registrations.some(x=>x.options.name==='sidebar.panellist'&&x.options.id==='spaces'));
 assert.ok(registrations.some(x=>x.options.name==='conversation.user.text.node'&&x.options.key==='space-document'));
 assert.ok(registrations.some(x=>x.options.name==='sidebar.right.pane.tab'&&x.options.key==='dsh-plugin-space'));
 assert.ok(registrations.some(x=>x.options.name==='sidebar.right.pane.tab.title'&&x.options.key==='dsh-plugin-space'));
 assert.equal(tabTypes[0].kind,'space-document');
 assert.equal(tabTypes[0].patterns[0],'dsh-resource://space/**');
 const card=registrations.find(x=>x.options.name==='conversation.user.text.node'&&x.options.key==='space-document');
 card.options.inject().adapter.navigation.openDocument('doc-1');
 assert.deepEqual(opened,['dsh-resource://space/doc-1']);
 const rule=rules.find(x=>x.id==='space-document');assert.ok(rule);
 const node=rule.match('space:doc-1 请改写',0);assert.equal(node.id,'space-document');assert.equal(node.start,0);assert.equal(node.end,11);assert.equal(node.data.docId,'doc-1');
 assert.equal(rule.match('前面 space:doc-1。后面',0).data.docId,'doc-1');
 assert.equal(rule.match('xspace:doc-1',0),undefined);
 assert.equal(commands[0].name,'space');assert.equal(typeof commands[0].icon,'function');assert.equal(await sources[0].codec.serialize('space:one%20two'),'space:one%20two');
 assert.equal(sources[0].openReference({}, {ref:'space:doc-2'}), true);assert.equal(opened.at(-1),'dsh-resource://space/doc-2');
 // The @ menu inserts through the shared reference payload.
 assert.equal(typeof sources[0].candidates,'function');
 const picked=sources[0].onPick({candidate:{name:'doc-9',label:'文档九',value:'doc-9'}});
 // A chip routes to its source by name, so the payload must carry that exact name.
 assert.equal(picked.insert.source,sources[0].name);assert.equal(picked.insert.ref,'space:doc-9');assert.equal(picked.insert.label,'文档九');assert.equal(picked.insert.appearance,'file');
 // One right-sidebar tab per document, retained across tab switches.
 assert.equal(tabTypes[0].multiple,true);
 assert.equal(tabTypes[0].keepMounted,true);
 // /space opens the themed picker for the captured Session; the overlay owns the dialog.
 const overlay=registrations.find(x=>x.options.name==='shell.overlay');
 assert.ok(overlay);assert.equal(overlay.options.id,'dsh-plugin-space');
 const injected=overlay.options.inject();
 const closed=injected.picker.getSnapshot();assert.equal(closed.open,false);assert.equal(closed.sessionId,null);
 commands[0].ui.run({sessionId:'session-1'});
 const openedPicker=injected.picker.getSnapshot();assert.equal(openedPicker.open,true);assert.equal(openedPicker.sessionId,'session-1');
 // P2: the review page's prompts entry, the per-tool cards and the tab menu.
 const adapter=card.options.inject().adapter;
 assert.equal(adapter.prompts.mcpReady,true);
 assert.equal(adapter.navigation.getDocumentId(),null);
 adapter.navigation.setDocumentId('doc-3');
 assert.equal(adapter.navigation.getDocumentId(),'doc-3');
 let followed=null;const unsubscribe=adapter.navigation.subscribeDocumentId(next=>{followed=next});
 adapter.navigation.openDocumentInPage('doc-4');
 assert.equal(followed,'doc-4');unsubscribe();
 assert.deepEqual(registrations.filter(x=>x.options.name==='tool.call.toolview').map(x=>x.options.key),
   ['space_document_read','space_suggest','space_suggestion_list']);
 assert.deepEqual(registrations.filter(x=>x.options.name==='sidebar.right.tab.menu.item').map(x=>x.options.id),
   ['space-copy-reference','space-copy-link','space-open-in-page','space-export-markdown','space-export-docx']);
 assert.equal(cardBodies.length,1);assert.equal(cardBodies[0].action,'cospace-review');assert.equal(typeof cardBodies[0].Body,'function');
});

test('plugin registers native agent tools and the web route against the same home and disposes them', async () => {
  const { apply } = await import('../adapters/dsh/index.js');
  const home = mkdtempSync(path.join(tmpdir(), 'space-apply-'));
  const disposers = [];
  const registeredTools = [];
  const routes = [];
  const sections = [];
  const kinds = [];
  const providers = [];
  const ctx = {
    get: () => undefined,
    inject: (_deps, fn) => fn(ctx),
    effect: fn => { disposers.push(fn()); },
    tools: { register: definition => { registeredTools.push(definition); return () => {}; } },
    webServer: { register: route => { routes.push(route); return () => {}; } },
    systemPrompt: {
      section: section => { sections.push(section); return () => {}; },
      getSectionOrder: name => (name === 'MCP_SERVERS' ? 3100 : 0),
    },
    actionCards: {
      register: kind => { kinds.push(kind); return () => {}; },
      record: () => {},
      skillProvider: (candidate, get) => () => ({ name: candidate.provider, list: async () => [candidate], get }),
    },
    skills: { registerProvider: create => { providers.push(create({ signal: new AbortController().signal })); return () => {}; } },
  };

  try {
    apply(ctx, { home });
    assert.deepEqual(registeredTools.map(definition => definition.name).sort(), [
      'space_comment_list', 'space_document_create', 'space_document_find',
      'space_document_outline', 'space_document_read', 'space_document_read_range',
      'space_suggest', 'space_suggest_batch', 'space_suggestion_get', 'space_suggestion_list',
    ]);
    for (const definition of registeredTools) {
      assert.equal(typeof definition.description, 'string');
      assert.ok(definition.parameters && definition.parameters.type === 'object');
      assert.equal(definition.output.schema.type, 'object');
      // The host projects parameters through a lossless-JSON snapshot that
      // rejects non-enumerable own keys and `$schema` preambles.
      const parameters = definition.parameters;
      assert.deepEqual(JSON.parse(JSON.stringify(parameters)), parameters);
      assert.ok(Reflect.ownKeys(parameters).every(key => Object.prototype.propertyIsEnumerable.call(parameters, key)));
      assert.equal(parameters.$schema, undefined);
    }
    // Success renders one JSON text block, the payload the client cards parse.
    const read = registeredTools.find(definition => definition.name === 'space_document_read');
    assert.deepEqual(read.output.render({}, { id: 'doc-1' }), [{ type: 'text', text: '{"id":"doc-1"}' }]);
    // A failure carries the public error code in the thrown message.
    await assert.rejects(read.execute({ id: 'space:missing' }), /DOCUMENT_NOT_FOUND/);
    assert.equal(routes[0].path, '/cospace-api');
    const created = await registeredTools.find(definition => definition.name === 'space_document_create')
      .execute({ text: '# In process', operationId: 'in-process-create' });
    let status, body;
    const request = {
      method: 'POST',
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ method: 'readDocument', args: { docId: created.id } }));
      },
    };
    await routes[0].handler(request, { writeHead(code) { status = code; }, end(value) { body = value; } }, { admitted: true });
    assert.equal(status, 200);
    assert.equal(JSON.parse(body).result.content, '# In process');
    // The behavioral guidance reaches the assembled system prompt.
    assert.match(sections[0].text, /space_document_create/);
    assert.match(sections[0].text, /Existing documents are never edited directly/);
    // The review card kind and its model-only skill are registered on the same
    // document service as the UI API.
    assert.equal(kinds.length, 1);
    assert.equal(kinds[0].action, 'cospace-review');
    assert.deepEqual(Object.keys(kinds[0].verbs), ['accept-all']);
    assert.equal(providers.length, 1);
    const [skill] = await providers[0].list();
    assert.equal(skill.invocation.userInvocable, false);
    const definition = await providers[0].get(skill);
    assert.match(definition.content, /"action":"cospace-review"/);
  } finally {
    for (const dispose of disposers.reverse()) dispose?.();
    rmSync(home, { recursive: true, force: true });
  }
});


test('the UI can read the signed-in account without exposing credentials', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-user-'));
  const host = createHostApi({ home, getUser: async () => ({ signedIn: true, name: 'Ada', avatarUrl: 'https://example.com/a.png' }) });
  const failing = createHostApi({ home, getUser: async () => { throw new Error('offline'); } });
  const localized = createHostApi({ home, getUser: async locale => ({ signedIn: true, locale }) });
  try {
    assert.deepEqual(await host.dispatch('getUser'), { signedIn: true, name: 'Ada', avatarUrl: 'https://example.com/a.png' });
    assert.equal(await failing.dispatch('getUser'), null);
    // The caller's UI language reaches the account reader unchanged.
    assert.deepEqual(await localized.dispatch('getUser', { locale: 'en' }), { signedIn: true, locale: 'en' });
  } finally { host.close(); failing.close(); localized.close(); rmSync(home, { recursive: true, force: true }); }
});

test('sending without a conversation resolves a target once and reuses it on retry', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-target-'));
  const sent = [];
  let resolved = 0;
  const host = createHostApi({
    home,
    prompt: async request => { sent.push(request); return { accepted: true }; },
    resolveTarget: async () => {
      resolved++;
      return { sessionId: 'created-session', created: true, workspace: { workspaceId: 'w1', title: 'Workspace' } };
    },
  });
  try {
    const created=await host.dispatch('createDocument',{content:'# D\n\nhello',operationId:'create'});
    const docId=created.id;
    const note = await host.dispatch('createComment', { docId, quote: 'hello', body: 'clarify', anchor: { from: 5, to: 10, version: 0 } });
    const payload = { docId, commentIds: [note.id], operationId: 'send-no-session' };
    const first = await host.dispatch('sendComments', payload);
    assert.equal(first.status, 'sent');
    assert.equal(first.sessionId, 'created-session');
    assert.equal(first.createdSession, true);
    assert.equal(first.workspace.workspaceId, 'w1');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].sessionId, 'created-session');
    assert.match(sent[0].content[0].text,/space_suggest_batch/);
    assert.doesNotMatch(sent[0].content[0].text,/clarify/);
    assert.equal(resolved, 1);
    const retry = await host.dispatch('sendComments', payload);
    assert.equal(retry.status, 'sent');
    assert.equal(retry.sessionId, 'created-session');
    assert.equal(sent.length, 1);
    assert.equal(resolved, 1);
  } finally { host.close(); rmSync(home, { recursive: true, force: true }); }
});

test('document deletion honors kernel send state and removes document-scoped instructions', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-delete-'));
  const host = createHostApi({ home, prompt: async () => ({ accepted: true }) });
  try {
    const created = await host.dispatch('createDocument', { title: 'Delete me', operationId: 'delete-create' });
    const doc = await host.dispatch('readDocument', { docId: created.id });
    const quote = 'Delete me';
    const note = await host.dispatch('createComment', { docId: created.id, quote, body: 'retain?', anchor: { from: 2, to: 2 + quote.length, version: doc.version } });
    await host.dispatch('saveInstructions', { scope: 'document', docId: created.id, content: 'Keep concise', baseVersion: 0, operationId: 'delete-instructions' });
    await host.dispatch('saveInstructions', { scope: 'global', content: 'Global preference', baseVersion: 0, operationId: 'global-instructions' });
    await host.kernel.prepareSend({docId:created.id,commentIds:[note.id],sessionId:'session-1',operationId:'delete-send'});
    await assert.rejects(host.dispatch('deleteDocument', { docId: created.id }), error => error.code === 'COMMENT_BUSY');
    assert.equal((await host.kernel.readReviewDocument(created.id)).comments[0].status,'sending');
    await host.kernel.finishSend({operationId:'delete-send',status:'failed'});
    assert.deepEqual(await host.dispatch('deleteDocument', { docId: created.id }), { id: created.id, deleted: true, treeRevision: 2 });
    assert.equal(await host.kernel.readReviewDocument(created.id),null);
    assert.equal(await host.kernel.readInstructions('document',created.id),null);
    assert.equal((await host.kernel.readInstructions('global')).content,'Global preference');
  } finally { host.close(); rmSync(home, { recursive: true, force: true }); }
});

test('unsupported unmarked databases fail closed without dropping legacy tables', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-schema-'));
  const db = new DatabaseSync(path.join(home, 'review.sqlite'));
  db.exec("CREATE TABLE review_documents(id TEXT PRIMARY KEY, version INTEGER NOT NULL, content TEXT NOT NULL); INSERT INTO review_documents VALUES('legacy',0,'keep me');");
  db.close();
  try {
    assert.throws(() => new SpaceService(home), /Unmarked or unsupported review database/);
    const verify = new DatabaseSync(path.join(home, 'review.sqlite'));
    try { assert.equal(verify.prepare('SELECT content FROM review_documents WHERE id=?').get('legacy')?.content, 'keep me'); }
    finally { verify.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('new conversation choice resolves a different target and preserves it on replay', async () => {
  const home=mkdtempSync(path.join(tmpdir(),'space-new-target-'));const resolved=[],sent=[];
  const host=createHostApi({home,resolveTarget:async request=>{resolved.push(request);return {sessionId:'new',created:true};},prompt:async request=>{sent.push(request);return {accepted:true};}});
  try {
    const created=await host.dispatch('createDocument',{content:'# D\n\nhello',operationId:'create'});
    const comment=await host.dispatch('createComment',{docId:created.id,quote:'hello',body:'review',anchor:{from:5,to:10,version:0}});
    const payload={docId:created.id,commentIds:[comment.id],newSessionFrom:'current',forceNew:true,operationId:'new-send'};
    const result=await host.dispatch('sendComments',payload);
    assert.equal(result.sessionId,'new');assert.equal(sent[0].sessionId,'new');
    assert.deepEqual(resolved,[{operationId:'new-send',forceNew:true,excludeSessionId:'current'}]);
    await host.dispatch('sendComments',payload);assert.equal(resolved.length,1);assert.equal(sent.length,1);
  } finally {host.close();rmSync(home,{recursive:true,force:true});}
});
