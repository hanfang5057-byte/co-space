import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SpaceService } from '../packages/review-core/src/space-service.js';

test('folders contain documents, reject cycles and non-empty deletion, and publish tree revisions',()=>{
  const home=mkdtempSync(path.join(tmpdir(),'cospace-tree-'));const space=new SpaceService(home);const events=[];space.subscribeChanges(event=>events.push(event));
  try {
    const root=space.getTreeSnapshot();
    const folder=space.createFolder({id:'folder-a',name:'规划',baseTreeRevision:root.treeRevision});
    const child=space.createFolder({id:'folder-b',parentId:'folder-a',name:'2027',baseTreeRevision:folder.treeRevision});
    const doc=space.createDocument({id:'doc-a',content:'# 计划',operationId:'create-doc-a',parentId:'folder-b',baseTreeRevision:child.treeRevision});
    assert.equal(space.getTreeSnapshot().nodes.find(node=>node.documentId===doc.id).parentId,'folder-b');
    assert.throws(()=>space.deleteFolder({nodeId:'folder-a',baseTreeRevision:space.getTreeSnapshot().treeRevision}),{code:'FOLDER_NOT_EMPTY'});
    assert.throws(()=>space.moveNode({nodeId:'folder-a',parentId:'folder-b',baseTreeRevision:space.getTreeSnapshot().treeRevision}),{code:'INVALID_INPUT'});
    const moved=space.moveNode({nodeId:'folder-b',parentId:null,baseTreeRevision:space.getTreeSnapshot().treeRevision});
    assert.equal(space.getTreeSnapshot().nodes.find(node=>node.id==='folder-b').parentId,null);
    assert.equal(moved.treeRevision,4);
    assert.ok(events.some(event=>event.type==='tree.changed'));
    space.deleteDocument('doc-a');
    assert.equal(space.getTreeSnapshot().nodes.some(node=>node.documentId==='doc-a'),false);
  } finally {space.close();rmSync(home,{recursive:true,force:true});}
});
