#!/usr/bin/env node
/** Offline, explicit migration from normalized SQLite rows to the ReviewKernel aggregate state. */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { acquireProfileOwnership } from '../packages/profile/index.js';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.js';
import { CollaborationStore } from '../packages/storage-sqlite/src/collaboration-store.js';
import { SqliteReviewStorage, initializeReviewKernelState } from '../packages/storage-sqlite/src/review-storage.js';

const quotePath=value=>`'${value.replaceAll("'","''")}'`;
const fail=(code,message)=>{throw Object.assign(new Error(message),{code})};

function backupDatabase(databasePath) {
  const destination=`${databasePath}.pre-kernel-${new Date().toISOString().replaceAll(':','-')}-${randomUUID().slice(0,8)}.bak`;
  const source=new DatabaseSync(databasePath);
  try { source.exec(`VACUUM INTO ${quotePath(destination)}`); } finally { source.close(); }
  const check=new DatabaseSync(destination,{readOnly:true});
  try {
    if(check.prepare('PRAGMA integrity_check').get()?.integrity_check!=='ok')fail('DATA_MIGRATION_INVALID','SQLite backup integrity validation failed');
    for(const table of ['review_documents','review_suggestions','review_operations','space_comments','space_comment_sends','collaboration_instructions']) {
      const sourceCount=new DatabaseSync(databasePath,{readOnly:true});
      try {
        const exists=sourceCount.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
        if(!exists)continue;
        const original=sourceCount.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;
        const copied=check.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;
        if(original!==copied)fail('DATA_MIGRATION_INVALID','SQLite backup row counts do not match the source');
      } finally { sourceCount.close(); }
    }
  } finally { check.close(); }
  return destination;
}

function legacyOperations(db) {
  const rows=[];
  for(const table of ['review_operations','collaboration_operations']) rows.push(...db.prepare(`SELECT id,fingerprint,result FROM "${table}"`).all());
  const unique=new Map();
  for(const row of rows) {
    const previous=unique.get(row.id);
    if(previous&&(previous.fingerprint!==row.fingerprint||previous.result!==row.result))fail('DATA_MIGRATION_INVALID','Conflicting legacy operation records share an ID');
    unique.set(row.id,row);
  }
  return [...unique.values()];
}

function captureState(space, collaboration) {
  const tree=space.getTreeSnapshot();
  const sendRows=new Map(space.repository.store.db.prepare('SELECT id,session_id,doc_id,status,payload FROM space_comment_sends').all().map(row=>{
    const comments=JSON.parse(row.payload);
    return [row.id,{operationId:row.id,sessionId:row.session_id,docId:row.doc_id,status:row.status,commentIds:comments.map(comment=>comment.id),comments}];
  }));
  const documents=tree.documents.map(summary=>{
    const document=space.readDocument(summary.id);
    const comments=space.listComments(summary.id).map(comment=>({...comment,...(sendRows.has(comment.requestId)?{send:sendRows.get(comment.requestId)}:{})}));
    return {...document,revision:document.revision??document.version,suggestions:space.listSuggestions(summary.id,'all').suggestions,comments};
  });
  const instructions=Object.fromEntries(collaboration.db.prepare('SELECT scope,content,version,updated_at FROM collaboration_instructions').all().map(row=>[row.scope==='global'?'global':row.scope,{scope:row.scope==='global'?'global':'document',...(row.scope.startsWith('doc:')?{docId:row.scope.slice(4)}:{}),content:row.content,version:row.version,updatedAt:row.updated_at}]));
  if(new Set(documents.map(document=>document.id)).size!==documents.length)fail('DATA_MIGRATION_INVALID','Duplicate document IDs in source state');
  if(documents.some(document=>!Array.isArray(document.suggestions)||!Array.isArray(document.comments)))fail('DATA_MIGRATION_INVALID','Incomplete review document in source state');
  const documentIds=new Set(documents.map(document=>document.id));
  if(tree.nodes.some(node=>node.kind==='document'&&!documentIds.has(node.documentId)))fail('DATA_MIGRATION_INVALID','Tree contains a document without review data');
  return {documents,nodes:tree.nodes,treeRevision:tree.treeRevision,instructions};
}

export function migrateReviewKernelState(home) {
  if(typeof home!=='string'||!path.isAbsolute(home))fail('INVALID_INPUT','Provide an absolute profile path');
  const profile=path.resolve(home),databasePath=path.join(profile,'review.sqlite');
  if(!existsSync(databasePath))fail('DATA_LAYOUT_MISMATCH','No review database exists at the selected profile');
  const release=acquireProfileOwnership(profile);
  let space,collaboration;
  try {
    const before=new DatabaseSync(databasePath,{readOnly:true});
    try {
      if(before.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_kernel_state'").get()&&before.prepare('SELECT 1 FROM review_kernel_state WHERE id=1').get()) {
        before.close();
        const current=new SqliteReviewStorage(databasePath);
        try { const state=current.readTree();return {status:'already-migrated',documents:state.documents.length,backup:null}; }
        finally { current.close(); }
      }
    } finally { try{before.close()}catch{} }
    const backup=backupDatabase(databasePath);
    space=new SpaceService(profile);
    collaboration=new CollaborationStore(profile);
    const state=captureState(space,collaboration);
    const operations=legacyOperations(space.repository.store.db);
    initializeReviewKernelState(databasePath,state,operations);
    const check=new SqliteReviewStorage(databasePath);
    try {
      const persisted=check.readTree();
      if(persisted.documents.length!==state.documents.length||persisted.nodes.length!==state.nodes.length||persisted.treeRevision!==state.treeRevision)fail('DATA_MIGRATION_INVALID','Migrated state validation does not match the source snapshot');
    } finally { check.close(); }
    return {status:'migrated',documents:state.documents.length,folders:state.nodes.filter(node=>node.kind==='folder').length,backup};
  } finally { collaboration?.close();space?.close();release(); }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  const args=process.argv.slice(2),index=args.indexOf('--home');
  if(index<0||!args[index+1]||!path.isAbsolute(args[index+1])) {
    console.error('Usage: node scripts/migrate-review-kernel-state.mjs --home <absolute-profile-path>');
    process.exitCode=2;
  } else {
    try { console.log(JSON.stringify(migrateReviewKernelState(args[index+1]))); }
    catch(error) { console.error(`Kernel state migration failed (${error.code||'INTERNAL_ERROR'}). Source data was retained.`);process.exitCode=1; }
  }
}
