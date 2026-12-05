import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SpaceService } from '../packages/review-core/src/space-service.js';

test('DSH import preserves source, merges non-conflicting rows, and rolls back ID collisions', () => {
  const root=mkdtempSync(path.join(tmpdir(),'cospace-dsh-migration-test-'));
  const source=path.join(root,'legacy'), target=path.join(root,'shared');
  try {
    let db=new SpaceService(source); db.createDocument({id:'legacy-doc',content:'# Legacy',operationId:'legacy-create'}); db.close();
    db=new SpaceService(target); db.createDocument({id:'shared-doc',content:'# Shared',operationId:'shared-create'}); db.close();
    const run=(from,to)=>spawnSync(process.execPath,['scripts/migrate-data.mjs','--from','dsh','--source',from,'--target',to],{encoding:'utf8'});
    const imported=run(source,target);
    assert.equal(imported.status,0,imported.stderr);
    assert.match(imported.stdout,/"status":"imported"/);
    const retried=run(source,target); assert.equal(retried.status,0,retried.stderr);
    db=new SpaceService(target); assert.equal(db.readDocument('legacy-doc').content,'# Legacy'); assert.equal(db.readDocument('shared-doc').content,'# Shared'); db.close();
    assert.ok(readdirSync(source).includes('review.sqlite'),'the source database remains in place');
    const duplicate=path.join(root,'duplicate'); db=new SpaceService(duplicate); db.createDocument({id:'legacy-doc',content:'# Conflict',operationId:'conflict-create'}); db.close();
    const conflict=run(source,duplicate);
    assert.equal(conflict.status,1);
    assert.match(conflict.stderr,/Import conflict/);
    db=new SpaceService(duplicate); assert.equal(db.readDocument('legacy-doc').content,'# Conflict'); db.close();
  } finally { rmSync(root,{recursive:true,force:true}); }
});
