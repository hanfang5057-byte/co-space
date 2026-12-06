const DB_NAME = 'cospace-review-prototype';
const DB_VERSION = 2;
const fail = (code, message) => { throw Object.assign(new Error(message), { code, faultDomain: 'core' }); };
const canonical = doc => doc ? ({ ...doc, content: doc.body ?? doc.content ?? '', version: doc.version ?? doc.revision ?? 0, revision: doc.revision ?? doc.version ?? 0, comments: doc.comments || [], suggestions: doc.suggestions || [] }) : null;
const stored = doc => { const { content, version, ...rest } = doc; return { ...rest, body: content, version, revision: doc.revision ?? 0 }; };
const treeNodes = (documents, folders) => [
  ...folders.map(item => ({ ...item, kind: 'folder', parentId: item.parentId || null, sortOrder: item.sortOrder || 0 })),
  ...documents.map(item => ({ id: `document:${item.id}`, kind: 'document', documentId: item.id, parentId: item.parentId || null, sortOrder: item.sortOrder || 0, createdAt: item.createdAt || null, updatedAt: item.updatedAt || item.createdAt || null })),
].sort((a,b)=>(a.parentId||'').localeCompare(b.parentId||'')||a.sortOrder-b.sortOrder||a.id.localeCompare(b.id));

function requestValue(request) {
  return new Promise((resolve, reject) => { request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error); });
}

export class IndexedDbReviewStorage {
  constructor({ indexedDB = globalThis.indexedDB, onCommit = () => {} } = {}) { if (!indexedDB) throw new TypeError('IndexedDB is unavailable'); this.indexedDB=indexedDB; this.onCommit=change=>{try{onCommit(change)}catch{}}; }
  async #open() {
    const db=await new Promise((resolve,reject)=>{const request=this.indexedDB.open(DB_NAME,DB_VERSION);request.onupgradeneeded=()=>{const value=request.result;if(!value.objectStoreNames.contains('documents'))value.createObjectStore('documents',{keyPath:'id'});if(!value.objectStoreNames.contains('operations'))value.createObjectStore('operations',{keyPath:'id'});if(!value.objectStoreNames.contains('folders'))value.createObjectStore('folders',{keyPath:'id'});if(!value.objectStoreNames.contains('meta'))value.createObjectStore('meta',{keyPath:'key'});};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    db.onversionchange=()=>db.close();return db;
  }
  async readDocument(id) { const db=await this.#open();try{return canonical(await requestValue(db.transaction('documents').objectStore('documents').get(id))||null);}finally{db.close();} }
  async listDocuments() { const db=await this.#open();try{return (await requestValue(db.transaction('documents').objectStore('documents').getAll())).map(canonical);}finally{db.close();} }
  async readTree() { const db=await this.#open();try{const tx=db.transaction(['documents','folders','meta']);const [documents,folders,revision]=await Promise.all([requestValue(tx.objectStore('documents').getAll()),requestValue(tx.objectStore('folders').getAll()),requestValue(tx.objectStore('meta').get('treeRevision'))]);return{documents:documents.map(canonical),nodes:treeNodes(documents,folders),treeRevision:revision?.value||0};}finally{db.close();} }
  async readInstructions(scope='global',docId) { const db=await this.#open();const key=scope==='global'?'instructions:global':`instructions:doc:${docId}`;try{return (await requestValue(db.transaction('meta').objectStore('meta').get(key)))?.value||null;}finally{db.close();} }
  async transactDocument(id, expectedVersion, operationId, requestPayload, mutate) {
    const db=await this.#open();return new Promise((resolve,reject)=>{const tx=db.transaction(['documents','operations'],'readwrite');const docs=tx.objectStore('documents'),ops=tx.objectStore('operations');let result,failure,committed=false;
      const operation=operationId?ops.get(operationId):null;const docRequest=docs.get(id);let ready=0;
      const apply=()=>{if(++ready<=(operation?1:0))return;try{if(operation?.result){if(operation.result.fingerprint!==JSON.stringify(requestPayload))fail('OPERATION_ID_CONFLICT','Operation ID reused with different input');result=operation.result.result;return;}const raw=docRequest.result;if(!raw)fail('DOCUMENT_NOT_FOUND','Document not found');const doc=canonical(raw);if(expectedVersion!==undefined&&expectedVersion!==null&&doc.revision!==expectedVersion)fail('VERSION_CONFLICT','Document changed');result=mutate(doc);doc.revision+=1;docs.put(stored(doc));committed={documentsChanged:[{id,revision:doc.revision}]};if(result&&typeof result==='object'&&!Array.isArray(result))result={...result,revision:doc.revision};if(operationId)ops.put({id:operationId,fingerprint:JSON.stringify(requestPayload),result});}catch(error){failure=error;try{tx.abort();}catch{}}};
      docRequest.onsuccess=apply;docRequest.onerror=()=>{failure=docRequest.error;try{tx.abort();}catch{}};if(operation){operation.onsuccess=apply;operation.onerror=()=>{failure=operation.error;try{tx.abort();}catch{}};}
      tx.oncomplete=()=>{db.close();if(committed)this.onCommit(committed);resolve(result);};tx.onabort=tx.onerror=()=>{db.close();reject(failure||tx.error||new Error('IndexedDB document transaction failed'));};
    });
  }
  async transactTree(expectedRevision, operationId, requestPayload, mutate) {
    const db=await this.#open();return new Promise((resolve,reject)=>{const tx=db.transaction(['documents','folders','operations','meta'],'readwrite');const docs=tx.objectStore('documents'),folders=tx.objectStore('folders'),ops=tx.objectStore('operations'),meta=tx.objectStore('meta');const dr=docs.getAll(),fr=folders.getAll(),rr=meta.get('treeRevision'),op=operationId?ops.get(operationId):null;let count=0,result,failure,committed=null;
      const apply=()=>{if(++count!==(op?4:3))return;try{if(op?.result){if(op.result.fingerprint!==JSON.stringify(requestPayload))fail('OPERATION_ID_CONFLICT','Operation ID reused with different input');result=op.result.result;return;}const revision=rr.result?.value||0;if(expectedRevision!==undefined&&expectedRevision!==revision)fail('TREE_CONFLICT','Tree changed; refresh and retry');const oldDocuments=new Map(dr.result.map(item=>[item.id,canonical(item)]));const tree={documents:dr.result.map(canonical),nodes:treeNodes(dr.result,fr.result),treeRevision:revision};result=mutate(tree);docs.clear();folders.clear();for(const document of tree.documents)docs.put(stored(document));for(const node of tree.nodes){if(node.kind==='folder')folders.put({id:node.id,name:node.name,parentId:node.parentId||null,sortOrder:node.sortOrder||0,createdAt:node.createdAt||new Date().toISOString(),updatedAt:node.updatedAt||new Date().toISOString()});}meta.put({key:'treeRevision',value:revision+1});if(result&&typeof result==='object'&&!Array.isArray(result))result={...result,treeRevision:revision+1};if(operationId)ops.put({id:operationId,fingerprint:JSON.stringify(requestPayload),result});const next=new Map(tree.documents.map(item=>[item.id,item]));const documentsChanged=[];for(const [id,document] of next)if(!oldDocuments.has(id)||oldDocuments.get(id).revision!==document.revision)documentsChanged.push({id,revision:document.revision});for(const id of oldDocuments.keys())if(!next.has(id))documentsChanged.push({id,revision:null,deleted:true});committed={treeRevision:revision+1,documentsChanged};}catch(error){failure=error;try{tx.abort();}catch{}}};
      for(const request of [dr,fr,rr,...(op?[op]:[])]){request.onsuccess=apply;request.onerror=()=>{failure=request.error;try{tx.abort();}catch{}};}
      tx.oncomplete=()=>{db.close();if(committed)this.onCommit(committed);resolve(result);};tx.onabort=tx.onerror=()=>{db.close();reject(failure||tx.error||new Error('IndexedDB tree transaction failed'));};
    });
  }
  async transactInstructions(input, requestPayload, mutate) {
    const db=await this.#open();return new Promise((resolve,reject)=>{const tx=db.transaction(['meta','operations'],'readwrite'),meta=tx.objectStore('meta'),ops=tx.objectStore('operations');const key=input.scope==='global'?'instructions:global':`instructions:doc:${input.docId}`;const current=meta.get(key),operation=input.operationId?ops.get(input.operationId):null;let result,failure,ready=0;
      const apply=()=>{if(++ready!==(operation?2:1))return;try{if(operation?.result){if(operation.result.fingerprint!==JSON.stringify(requestPayload))fail('OPERATION_ID_CONFLICT','Operation ID reused with different input');result=operation.result.result;return;}const prior=current.result?.value;result=mutate(prior?.version||0);meta.put({key,value:result});if(input.operationId)ops.put({id:input.operationId,fingerprint:JSON.stringify(requestPayload),result});}catch(error){failure=error;try{tx.abort();}catch{}}};
      for(const request of [current,...(operation?[operation]:[])]){request.onsuccess=apply;request.onerror=()=>{failure=request.error;try{tx.abort();}catch{}};}
      tx.oncomplete=()=>{db.close();resolve(result);};tx.onabort=tx.onerror=()=>{db.close();reject(failure||tx.error||new Error('IndexedDB instruction transaction failed'));};
    });
  }
}
