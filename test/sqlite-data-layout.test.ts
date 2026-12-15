import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_LAYOUT_VERSION, readDataLayout } from '../packages/storage-sqlite/src/data-layout.ts';

test('data layout reader distinguishes legacy, marked and invalid profile data', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-data-layout-'));
  const file = path.join(home, 'review.sqlite');
  try {
    assert.equal(readDataLayout(home), 1);

    let db = new DatabaseSync(file);
    db.exec('CREATE TABLE legacy_rows(id INTEGER PRIMARY KEY);');
    db.close();
    assert.equal(readDataLayout(home), 1);

    db = new DatabaseSync(file);
    db.exec('CREATE TABLE collaboration_instructions(scope TEXT PRIMARY KEY, payload TEXT);');
    db.close();
    assert.equal(readDataLayout(home), 2);

    db = new DatabaseSync(file);
    db.exec(`CREATE TABLE cospace_data_layout(id INTEGER PRIMARY KEY, version INTEGER);
      INSERT INTO cospace_data_layout(id,version) VALUES(1,${DATA_LAYOUT_VERSION});`);
    db.close();
    assert.equal(readDataLayout(home), DATA_LAYOUT_VERSION);

    db = new DatabaseSync(file);
    db.exec('UPDATE cospace_data_layout SET version=0 WHERE id=1;');
    db.close();
    assert.throws(() => readDataLayout(home), /Invalid CoSpace data layout marker/);

    db = new DatabaseSync(file);
    db.exec("UPDATE cospace_data_layout SET version='current' WHERE id=1;");
    db.close();
    assert.throws(() => readDataLayout(home), /Invalid CoSpace data layout marker/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
