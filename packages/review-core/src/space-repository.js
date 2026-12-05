import { createHash, randomUUID } from 'node:crypto';
import { ReviewError, ReviewStore } from './review-core.js';
import { CommentStore } from './comments.js';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const batchOperationId = (kind, docId, commentId, operationIds) => `${kind}:${createHash('sha256').update(JSON.stringify([docId, commentId, operationIds])).digest('hex').slice(0, 48)}`;
const agentTypes = new Set(['workbuddy', 'claude', 'codex', 'deepseek', 'glm', 'agent']);
const normalizeAgent = value => { const key = typeof value === 'string' ? value.trim().toLowerCase() : ''; return agentTypes.has(key) ? key : 'agent'; };

/** Persistence boundary for document review data. All SQL stays behind this class. */
export class SpaceRepository {
  constructor(databaseFile, options) {
    this.store = new ReviewStore(databaseFile, options);
    this.store.db.prepare("INSERT OR IGNORE INTO space_tree_meta(key,value) VALUES('tree_revision',0)").run();
    this.comments = new CommentStore(this.store.db);
  }
  close() { this.comments.close(); this.store.close(); }
  createDocument(input) { return this.createDocumentInTree(input); }
  createDocumentInTree({id,content,operationId,parentId=null,baseTreeRevision}) {
    const db=this.store.db;
    return this.store.transaction(()=>{
      const payload={action:'create',...(id===undefined?{}:{id}),content,parentId};
      const fingerprint=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const existing=db.prepare('SELECT fingerprint,result FROM review_operations WHERE id=?').get(operationId);
      if(existing){
        const result=JSON.parse(existing.result);
        // Accept operation records written before the daemon owned ID generation.
        const legacy=createHash('sha256').update(JSON.stringify({action:'create',id:result.id,content,parentId})).digest('hex');
        const olderLegacy=parentId===null?createHash('sha256').update(JSON.stringify({action:'create',id:result.id,content})).digest('hex'):null;
        if(existing.fingerprint!==fingerprint&&existing.fingerprint!==legacy&&existing.fingerprint!==olderLegacy)throw new ReviewError('OPERATION_ID_CONFLICT','Operation ID reused');
        if(existing.fingerprint!==fingerprint)db.prepare('UPDATE review_operations SET fingerprint=? WHERE id=?').run(fingerprint,operationId);
        return result;
      }
      const revision=db.prepare("SELECT value FROM space_tree_meta WHERE key='tree_revision'").get()?.value??0;
      if(baseTreeRevision!==undefined&&baseTreeRevision!==revision)throw Object.assign(new Error('目录已被其他窗口修改，请刷新后重试'),{code:'TREE_CONFLICT'});
      if(parentId&&!db.prepare("SELECT id FROM space_nodes WHERE id=? AND kind='folder'").get(parentId))throw Object.assign(new Error('目标文件夹不存在'),{code:'DOCUMENT_NOT_FOUND'});
      const documentId=id??`doc-${randomUUID()}`;
      const result=this.store.createDocument({id:documentId,content,operationId});
      const order=db.prepare('SELECT COALESCE(MAX(sort_order),-1)+1 n FROM space_nodes WHERE parent_id IS ?').get(parentId).n;
      const now=new Date().toISOString();
      db.prepare("INSERT INTO space_nodes VALUES(?,'document',?,?,NULL,?,?,?)").run(`document:${documentId}`,parentId,order,documentId,now,now);
      db.prepare("UPDATE space_tree_meta SET value=value+1 WHERE key='tree_revision'").run();
      db.prepare('UPDATE review_operations SET fingerprint=? WHERE id=?').run(fingerprint,operationId);
      return result;
    });
  }
  treeSnapshot() { const db=this.store.db; return { treeRevision:db.prepare("SELECT value FROM space_tree_meta WHERE key='tree_revision'").get()?.value??0, nodes:db.prepare('SELECT id,kind,parent_id AS parentId,sort_order AS sortOrder,folder_name AS name,document_id AS documentId,created_at AS createdAt,updated_at AS updatedAt FROM space_nodes ORDER BY parent_id,sort_order,id').all() }; }
  #treeWrite(baseTreeRevision,fn) { const db=this.store.db; db.exec('BEGIN IMMEDIATE'); try { const revision=db.prepare("SELECT value FROM space_tree_meta WHERE key='tree_revision'").get()?.value??0; if(baseTreeRevision!==undefined&&baseTreeRevision!==revision) throw Object.assign(new Error('目录已被其他窗口修改，请刷新后重试'),{code:'TREE_CONFLICT',details:{currentTreeRevision:revision}}); const result=fn(db); db.prepare("UPDATE space_tree_meta SET value=value+1 WHERE key='tree_revision'").run(); const treeRevision=revision+1; db.exec('COMMIT'); return {...result,treeRevision}; } catch(e) { try{db.exec('ROLLBACK')}catch{} throw e; } }
  createFolder({parentId=null,name,baseTreeRevision,operationId}) {
    const folderName=typeof name==='string'?name.trim():'';
    if((parentId!==null&&(typeof parentId!=='string'||parentId===''))||!folderName||[...folderName].length>100)throw Object.assign(new Error('文件夹名称无效'),{code:'INVALID_INPUT'});
    return this.store.transaction(()=>this.store.operationInTransaction(operationId,{action:'create-folder',parentId,name:folderName},()=>{
      const db=this.store.db;
      const revision=db.prepare("SELECT value FROM space_tree_meta WHERE key='tree_revision'").get()?.value??0;
      if(baseTreeRevision!==undefined&&baseTreeRevision!==revision)throw Object.assign(new Error('目录已被其他窗口修改，请刷新后重试'),{code:'TREE_CONFLICT',details:{currentTreeRevision:revision}});
      if(parentId&&!db.prepare("SELECT id FROM space_nodes WHERE id=? AND kind='folder'").get(parentId))throw Object.assign(new Error('目标文件夹不存在'),{code:'DOCUMENT_NOT_FOUND'});
      const id=`folder-${randomUUID()}`;
      const order=db.prepare('SELECT COALESCE(MAX(sort_order),-1)+1 n FROM space_nodes WHERE parent_id IS ?').get(parentId).n;
      const now=new Date().toISOString();
      db.prepare("INSERT INTO space_nodes VALUES(?,'folder',?,?,?,NULL,?,?)").run(id,parentId,order,folderName,now,now);
      db.prepare("UPDATE space_tree_meta SET value=value+1 WHERE key='tree_revision'").run();
      return{id,kind:'folder',parentId,name:folderName,treeRevision:revision+1};
    }));
  }
  moveNode({nodeId,parentId=null,beforeNodeId=null,baseTreeRevision}) { return this.#treeWrite(baseTreeRevision,db=>{const node=db.prepare('SELECT * FROM space_nodes WHERE id=?').get(nodeId);if(!node)throw Object.assign(new Error('目录节点不存在'),{code:'DOCUMENT_NOT_FOUND'});if(parentId&& !db.prepare("SELECT id FROM space_nodes WHERE id=? AND kind='folder'").get(parentId))throw Object.assign(new Error('目标必须是文件夹'),{code:'INVALID_INPUT'});let p=parentId;while(p){if(p===nodeId)throw Object.assign(new Error('不能移动到自身或子目录'),{code:'INVALID_INPUT'});p=db.prepare('SELECT parent_id FROM space_nodes WHERE id=?').get(p)?.parent_id??null;}const siblings=db.prepare('SELECT id FROM space_nodes WHERE parent_id IS ? AND id<>? ORDER BY sort_order,id').all(parentId,nodeId).map(x=>x.id);let at=beforeNodeId?siblings.indexOf(beforeNodeId):siblings.length;if(at<0)throw Object.assign(new Error('排序位置无效'),{code:'INVALID_INPUT'});siblings.splice(at,0,nodeId);siblings.forEach((id,index)=>db.prepare('UPDATE space_nodes SET parent_id=?,sort_order=?,updated_at=? WHERE id=?').run(parentId,index,new Date().toISOString(),id));return{nodeId,parentId};}); }
  deleteFolder({nodeId,baseTreeRevision}) { return this.#treeWrite(baseTreeRevision,db=>{const row=db.prepare("SELECT id FROM space_nodes WHERE id=? AND kind='folder'").get(nodeId);if(!row)throw Object.assign(new Error('文件夹不存在'),{code:'DOCUMENT_NOT_FOUND'});if(db.prepare('SELECT 1 FROM space_nodes WHERE parent_id=? LIMIT 1').get(nodeId))throw Object.assign(new Error('请先移动或删除文件夹中的内容'),{code:'FOLDER_NOT_EMPTY'});db.prepare('DELETE FROM space_nodes WHERE id=?').run(nodeId);return{nodeId,deleted:true};}); }
  renameFolder({nodeId,name,baseTreeRevision}) { if(typeof name!=='string'||!name.trim()||[...name.trim()].length>100)throw Object.assign(new Error('文件夹名称无效'),{code:'INVALID_INPUT'});return this.#treeWrite(baseTreeRevision,db=>{const row=db.prepare("SELECT id FROM space_nodes WHERE id=? AND kind='folder'").get(nodeId);if(!row)throw Object.assign(new Error('文件夹不存在'),{code:'DOCUMENT_NOT_FOUND'});db.prepare('UPDATE space_nodes SET folder_name=?,updated_at=? WHERE id=?').run(name.trim(),new Date().toISOString(),nodeId);return{nodeId,name:name.trim()};}); }
  readDocument(id) { return this.store.readDocument(id); }
  propose(input) { return this.store.propose(input); }
  proposeWithComment(input) {
    return this.store.transaction(() => {
      const result = this.store.propose(input);
      const linked = this.comments.recordSuggestionsInTransaction({
        docId: input.docId,
        commentId: input.commentId,
        suggestionIds: [result.suggestion.id],
        operationId: batchOperationId('suggest-link', input.docId, input.commentId, [input.operationId]),
      });
      if (linked.replay) {
        const comment = this.comments.list(input.docId).find(item => item.id === input.commentId);
        return { ...result, comment: { commentId: input.commentId, suggestionIds: linked.suggestionIds, replay: true, status: comment?.status ?? 'processed' } };
      }
      const completion = this.comments.completeProcessingInTransaction({
        docId: input.docId,
        operationId: batchOperationId('suggest-complete', input.docId, input.commentId, [input.operationId]),
        results: [{ commentId: input.commentId, suggestionIds: linked.suggestionIds }],
      });
      return { ...result, comment: { ...completion.results[0], suggestionIds: linked.suggestionIds, replay: false, status: 'processed' } };
    });
  }
  proposeBatch({ docId, baseVersion, commentId, suggestions }) {
    if (!Array.isArray(suggestions) || suggestions.length < 1 || suggestions.length > 50) throw new ReviewError('INVALID_INPUT', 'Batch must contain 1 to 50 suggestions');
    const allowed = new Set(['from', 'to', 'expected', 'replacement', 'operationId', 'author', 'explanation']);
    if (suggestions.some(item => !item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !allowed.has(key)))) throw new ReviewError('INVALID_INPUT', 'Invalid batch suggestion fields');
    if (new Set(suggestions.map(item => item.operationId)).size !== suggestions.length) throw new ReviewError('INVALID_INPUT', 'Suggestion operation IDs must be unique');
    return this.store.transaction(() => {
      const results = suggestions.map((item, index) => {
        const result = this.store.propose({ docId, baseVersion, ...item });
        return { index, operationId: item.operationId, success: true, suggestion: result.suggestion };
      });
      let comment;
      if (commentId) {
        const suggestionIds = results.map(item => item.suggestion.id);
        const linked = this.comments.recordSuggestionsInTransaction({
          docId,
          commentId,
          suggestionIds,
          operationId: batchOperationId('batch-link', docId, commentId, suggestions.map(item => item.operationId)),
        });
        const completion = this.comments.completeProcessingInTransaction({
          docId,
          operationId: batchOperationId('batch-complete', docId, commentId, suggestions.map(item => item.operationId)),
          results: [{ commentId, suggestionIds: linked.suggestionIds }],
        });
        comment = { ...completion.results[0], suggestionIds: linked.suggestionIds, replay: linked.replay && completion.replay };
      }
      return { docId, baseVersion, results, ...(comment ? { comment: { ...comment, status: 'processed' } } : {}) };
    });
  }
  decideBatch(decisions) {
    if (!Array.isArray(decisions) || decisions.length < 1 || decisions.length > 50) throw new ReviewError('INVALID_INPUT', 'Batch must contain 1 to 50 decisions');
    if (new Set(decisions.map(item => item.suggestionId)).size !== decisions.length || new Set(decisions.map(item => item.operationId)).size !== decisions.length) throw new ReviewError('INVALID_INPUT', 'Decision suggestion IDs and operation IDs must be unique');
    if (new Set(decisions.map(item => item.docId)).size !== 1) throw new ReviewError('INVALID_INPUT', 'All decisions must target one document');
    return this.store.transaction(() => decisions.map(item => this.store.decide(item)));
  }
  decide(input) {
    // Keep the mutation result idempotent, but attach a fresh authoritative
    // snapshot outside the operation record so a retry can still reconcile
    // mutations that happened after the original decision.
    return this.store.transaction(() => {
      const decision = this.store.decide(input);
      return {
        ...decision,
        document: { ...this.store.readDocument(input.docId), comments: this.comments.list(input.docId) },
      };
    });
  }
  updateContent(input) { return this.store.updateContent(input); }
  createComment(input) { return this.comments.create(input); }
  deleteComment(input) { return this.comments.delete(input); }
  listComments(docId) { return this.comments.list(docId); }
  completeCommentProcessing(input) { return this.comments.completeProcessing(input); }
  linkCommentSuggestion(input) { return this.comments.linkSuggestion(input); }
  findSend(id) { return this.comments.findSend(id); }
  prepareSend(input) { return this.comments.prepareSend(input); }
  finishSend(input) { return this.comments.finishSend(input); }
  markInterruptedUnknown() { return this.comments.markInterruptedUnknown(); }
  listDocuments() {
    return this.store.db.prepare("SELECT id,content,version,ui_revision,created_at,updated_at,(SELECT COUNT(*) FROM review_suggestions s WHERE s.doc_id=d.id AND s.status IN ('pending','conflicted')) AS pending FROM review_documents d ORDER BY COALESCE(NULLIF(updated_at,''), NULLIF(created_at,'')) DESC, rowid DESC").all();
  }
  getDocumentSummaries() {
    return this.store.db.prepare("SELECT id,version,ui_revision,created_at,updated_at,(SELECT COUNT(*) FROM review_suggestions s WHERE s.doc_id=d.id AND s.status IN ('pending','conflicted')) AS pending FROM review_documents d ORDER BY COALESCE(NULLIF(updated_at,''), NULLIF(created_at,'')) DESC, rowid DESC").all();
  }
  getDocumentRevision(id) { return this.store.db.prepare('SELECT ui_revision FROM review_documents WHERE id=?').get(id)?.ui_revision ?? null; }
  listSuggestions(id, status) {
    const doc = this.readDocument(id);
    const allowed = new Set(['all', 'pending', 'accepted', 'rejected', 'conflicted']);
    if (!allowed.has(status)) fail('INVALID_INPUT', 'Invalid suggestion status');
    const rows = this.store.db.prepare('SELECT id,status,base_version,from_pos,to_pos,expected,replacement,author,explanation,created_at,created_order FROM review_suggestions WHERE doc_id=? ORDER BY created_order').all(id);
    return { id, version: doc.version, suggestions: rows.filter(row => status === 'all' || row.status === status).map(row => ({ id: row.id, status: row.status, baseVersion: row.base_version, from: row.from_pos, to: row.to_pos, expected: row.expected, replacement: row.replacement, author: normalizeAgent(row.author), explanation: row.explanation || '', createdAt: row.created_at || null, order: row.created_order })) };
  }
  deleteDocument(id) {
    if (typeof id !== 'string' || !id) fail('INVALID_INPUT', 'Document ID is required');
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare('SELECT id FROM review_documents WHERE id=?').get(id)) fail('DOCUMENT_NOT_FOUND', 'Document not found');
      db.prepare('DELETE FROM space_nodes WHERE document_id=?').run(id);
      db.prepare("UPDATE space_tree_meta SET value=value+1 WHERE key='tree_revision'").run();
      if (db.prepare("SELECT id FROM space_comments WHERE doc_id=? AND status='sending' LIMIT 1").get(id)) fail('COMMENT_BUSY', 'A comment for this document is being sent');
      db.prepare('DELETE FROM space_comments WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM space_comment_sends WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM space_comment_results WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM space_comment_completions WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM review_suggestions WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM review_changes WHERE doc_id=?').run(id);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_instructions'").get()) {
        db.prepare('DELETE FROM collaboration_instructions WHERE scope=?').run(`doc:${id}`);
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_operations'").get()) {
        db.prepare("DELETE FROM collaboration_operations WHERE json_extract(result, '$.scope')='document' AND json_extract(result, '$.docId')=?").run(id);
      }
      db.prepare("DELETE FROM review_operations WHERE CASE WHEN json_valid(result) THEN CASE WHEN json_type(result,'$.content')='text' THEN json_extract(result,'$.id') END END=?").run(id);
      db.prepare('DELETE FROM review_documents WHERE id=?').run(id);
      db.exec('COMMIT');
      return { id, deleted: true };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }
}
