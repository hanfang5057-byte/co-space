import { safeErrorCode, safeFaultDomain } from '../../diagnostics/src/index.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { migrateDatabase } from './migrations/index.js';
import { applySuggestionDecision, proposeSuggestion, normalizeSuggestionMetadata, updateDocumentContent, canEditDocument } from '@cospace/review-core';

export class ReviewError extends Error { constructor(code,message,details={}) { super(message); this.code=code; this.faultDomain='core'; this.details=details; } }
const fail=(code,message,details)=>{throw new ReviewError(code,message,details)};
const json=JSON.stringify, parse=JSON.parse;
const validId=x=>typeof x==='string'&&x.length>0&&x.length<=200;
const fingerprint=x=>createHash('sha256').update(json(x)).digest('hex');
const context=(s,from,to)=>({before:s.slice(Math.max(0,from-32),from),after:s.slice(to,to+32)});
export class ReviewStore {
  constructor(databasePath, { diagnostics = () => {} } = {}) {
    this.diagnostics = (...args) => { try { diagnostics(...args); } catch {} };
    try { this.db=new DatabaseSync(databasePath,{timeout:5000}); this.diagnostics('database.open', { outcome: 'success' }); }
    catch (error) { this.diagnostics('database.failure', { level: 'error', outcome: 'failure', errorCode: safeErrorCode(error), faultDomain: safeFaultDomain(error) }); throw error; }
    this.transactionDepth=0;
    try { migrateDatabase(this.db,databasePath===':memory:'?null:path.dirname(path.resolve(databasePath)),{journalMode:true,databasePath,diagnostics:this.diagnostics}); }
    catch(error) { this.db.close(); throw error; }
  }
  close(){this.db.close()}
  transaction(fn){if(this.transactionDepth>0)return fn();let begun=false;try{this.db.exec('BEGIN IMMEDIATE');begun=true;this.transactionDepth++;const result=fn();this.db.exec('COMMIT');return result}catch(error){if(begun)try{this.db.exec('ROLLBACK')}catch{}if(safeFaultDomain(error)!=='core')this.diagnostics('database.transaction.failure',{level:'warn',outcome:'failure',errorCode:safeErrorCode(error),faultDomain:safeFaultDomain(error)});throw error}finally{if(begun)this.transactionDepth--}}
  operation(id,payload,fn){if(!validId(id))fail('INVALID_INPUT','Stable operationId required');if(this.transactionDepth>0)return this.operationInTransaction(id,payload,fn);return this.transaction(()=>this.operationInTransaction(id,payload,fn))}
  operationInTransaction(id,payload,fn){const fp=fingerprint(payload),old=this.db.prepare('SELECT * FROM review_operations WHERE id=?').get(id);if(old){if(old.fingerprint!==fp)fail('OPERATION_ID_CONFLICT','Operation ID reused');return parse(old.result)}const result=fn();this.db.prepare('INSERT INTO review_operations VALUES(?,?,?)').run(id,fp,json(result));return result}
  createDocument({id,content,operationId}){if(!validId(id)||typeof content!=='string')fail('INVALID_INPUT','Document ID and Markdown text are required');return this.operation(operationId,{action:'create',id,content},()=>{if(this.db.prepare('SELECT id FROM review_documents WHERE id=?').get(id))fail('DOCUMENT_EXISTS','Document exists');const createdAt=new Date().toISOString();this.db.prepare('INSERT INTO review_documents(id,version,content,created_at,updated_at) VALUES(?,0,?,?,?)').run(id,content,createdAt,createdAt);return{id,version:0,content}})}
  canEditDocument(id){const suggestions=this.db.prepare("SELECT status FROM review_suggestions WHERE doc_id=?").all(id);const hasCommentTable=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='space_comments'").get();const comments=hasCommentTable?this.db.prepare('SELECT status FROM space_comments WHERE doc_id=?').all(id):[];return canEditDocument({suggestions,comments})}
  readDocument(id){const d=this.db.prepare('SELECT * FROM review_documents WHERE id=?').get(id);if(!d)fail('DOCUMENT_NOT_FOUND','Document not found');const suggestions=this.db.prepare('SELECT * FROM review_suggestions WHERE doc_id=? AND status IN (\'pending\',\'conflicted\') ORDER BY created_order').all(id).map(s=>({id:s.id,status:s.status,order:s.created_order,baseVersion:s.base_version,from:s.from_pos,to:s.to_pos,expected:s.expected,replacement:s.replacement,before:s.before_context,after:s.after_context,...normalizeSuggestionMetadata({author:s.author,explanation:s.explanation}),createdAt:s.created_at||null}));return{id:d.id,version:d.version,revision:d.ui_revision,content:d.content,createdAt:d.created_at||null,updatedAt:d.updated_at||null,suggestions,editable:this.canEditDocument(id)}}
  updateContent({docId,baseVersion,content,operationId}) {
    if(!validId(docId)||!Number.isInteger(baseVersion)||baseVersion<0||typeof content!=='string')fail('INVALID_INPUT','Document, base version and Markdown content are required');
    return this.operation(operationId,{action:'edit',docId,baseVersion,content},()=>{
      const current=this.readDocument(docId);
      const comments=this.db.prepare("SELECT status FROM space_comments WHERE doc_id=? AND status IN ('pending','sending','failed','unknown')").all(docId);
      const document={id:docId,content:current.content,version:current.version,suggestions:current.suggestions,comments};
      const result=updateDocumentContent(document,{baseVersion,content});
      if(result.unchanged)return result;
      const updatedAt=new Date().toISOString();
      this.db.prepare('UPDATE review_documents SET content=?,version=?,updated_at=? WHERE id=?').run(content,result.version,updatedAt,docId);
      this.db.prepare('INSERT INTO review_changes(doc_id,version,from_pos,to_pos,inserted_length,suggestion_order) VALUES(?,?,?,?,?,0)').run(docId,result.version,0,current.content.length,content.length);
      return result;
    });
  }
  propose(input) {
    const {docId,baseVersion,from,to,expected,replacement,operationId}=input;
    const {author,explanation}=normalizeSuggestionMetadata(input);
    return this.operation(operationId,{action:'propose',docId,baseVersion,from,to,expected,replacement,author,explanation},()=>{
      const current=this.readDocument(docId);
      const model={id:docId,content:current.content,version:current.version,suggestions:this.db.prepare('SELECT id,status,base_version,from_pos,to_pos,expected,replacement,author,explanation,created_at,created_order FROM review_suggestions WHERE doc_id=? ORDER BY created_order').all(docId).map(item=>({id:item.id,status:item.status,baseVersion:item.base_version,from:item.from_pos,to:item.to_pos,expected:item.expected,replacement:item.replacement,author:item.author,explanation:item.explanation,createdAt:item.created_at,order:item.created_order}))};
      const proposed=proposeSuggestion(model,{baseVersion,from,to,expected,replacement,author,explanation},{createId:()=>null});
      const suggestion=proposed.suggestion;
      const id=this.db.prepare('INSERT INTO review_suggestions(doc_id,status,base_version,from_pos,to_pos,expected,replacement,before_context,after_context,created_order,author,created_at,explanation) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(docId,'pending',suggestion.baseVersion,suggestion.from,suggestion.to,suggestion.expected,suggestion.replacement,suggestion.before,suggestion.after,suggestion.order,suggestion.author,suggestion.createdAt,suggestion.explanation).lastInsertRowid;
      return{docId,id,version:current.version,suggestion:{id,from:suggestion.from,to:suggestion.to,expected:suggestion.expected,replacement:suggestion.replacement,author:suggestion.author,explanation:suggestion.explanation,createdAt:suggestion.createdAt}};
    });
  }
  decide({docId,suggestionId,decision,operationId}) {
    if (!['accept','reject'].includes(decision)) fail('INVALID_INPUT','Invalid decision');
    return this.operation(operationId,{action:'decide',docId,suggestionId,decision},()=>{
      const row=this.db.prepare('SELECT * FROM review_documents WHERE id=?').get(docId);
      if(!row)fail('DOCUMENT_NOT_FOUND','Document not found');
      const suggestions=this.db.prepare('SELECT id,status,base_version,from_pos,to_pos,expected,replacement,created_order FROM review_suggestions WHERE doc_id=? ORDER BY created_order').all(docId).map(item=>({id:item.id,status:item.status,baseVersion:item.base_version,from:item.from_pos,to:item.to_pos,expected:item.expected,replacement:item.replacement,order:item.created_order}));
      const document={content:row.content,version:row.version,suggestions};
      const result=applySuggestionDecision(document,{suggestionId,decision});
      if(result.status==='accepted') {
        const updatedAt=new Date().toISOString();
        this.db.prepare('UPDATE review_documents SET content=?,version=?,updated_at=? WHERE id=?').run(document.content,document.version,updatedAt,docId);
        this.db.prepare('INSERT INTO review_changes(doc_id,version,from_pos,to_pos,inserted_length,suggestion_order) VALUES(?,?,?,?,?,?)').run(docId,result.version,result.change.from,result.change.to,result.change.insertedLength,result.change.suggestionOrder);
      }
      for(const item of suggestions) {
        if(item.id===suggestionId) this.db.prepare('UPDATE review_suggestions SET status=? WHERE id=?').run(item.status,item.id);
        else if(item.status==='conflicted') this.db.prepare("UPDATE review_suggestions SET status='conflicted' WHERE id=? AND status='pending'").run(item.id);
        else if(item.status==='pending') this.db.prepare('UPDATE review_suggestions SET from_pos=?,to_pos=?,base_version=? WHERE id=? AND status=\'pending\'').run(item.from,item.to,item.baseVersion,item.id);
      }
      const {change,...publicResult}=result;
      return publicResult;
    });
  }
}
