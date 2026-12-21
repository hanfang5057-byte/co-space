import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { migrateDatabase } from '../../../packages/storage-sqlite/src/migrations/index.ts';
import { updateCollaborationInstructions } from '@cospace/review-core';
import type { SaveInstructionsInput } from '@cospace/review-core';

type Diagnostics = (event: string, fields?: Record<string, unknown>) => void;
const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code });
};

/** User-owned global and document-level style preferences. */
export class CollaborationStore {
  db: DatabaseSync;
  constructor(home: string, { diagnostics }: { diagnostics?: Diagnostics } = {}) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(home, 'review.sqlite'), { timeout: 5000 });
    try {
      migrateDatabase(this.db, home, {
        databasePath: path.join(home, 'review.sqlite'),
        diagnostics,
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  readInstructions(docId: string) {
    const global = this.db
      .prepare(
        "SELECT content,version,updated_at FROM collaboration_instructions WHERE scope='global'",
      )
      .get();
    const local = this.db
      .prepare('SELECT content,version,updated_at FROM collaboration_instructions WHERE scope=?')
      .get(`doc:${docId}`);
    return {
      global: global
        ? { content: global.content, version: global.version, updatedAt: global.updated_at }
        : null,
      document: local
        ? { content: local.content, version: local.version, updatedAt: local.updated_at }
        : null,
    };
  }

  saveInstructions({
    scope = 'global',
    docId,
    content,
    baseVersion,
    operationId,
  }: SaveInstructionsInput) {
    if (typeof operationId !== 'string' || !operationId)
      fail('INVALID_INPUT', 'Operation ID required');
    const key = scope === 'global' ? 'global' : `doc:${docId}`;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ key, content, baseVersion }))
      .digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const replay = this.db
        .prepare('SELECT fingerprint,result FROM collaboration_operations WHERE id=?')
        .get(operationId);
      if (replay) {
        if (replay.fingerprint !== fingerprint)
          fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
        this.db.exec('COMMIT');
        if (typeof replay.result !== 'string')
          fail('DATA_MIGRATION_INVALID', 'Stored operation result is invalid');
        return JSON.parse(String(replay.result));
      }
      const row = this.db
        .prepare('SELECT version FROM collaboration_instructions WHERE scope=?')
        .get(key);
      const version = typeof row?.version === 'number' ? row.version : Number(row?.version ?? 0);
      const next = updateCollaborationInstructions({
        scope,
        docId,
        content,
        baseVersion,
        currentVersion: version,
      });
      this.db
        .prepare(
          `
        INSERT INTO collaboration_instructions(scope,content,version,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(scope) DO UPDATE SET content=excluded.content,version=excluded.version,updated_at=excluded.updated_at
      `,
        )
        .run(key, next.content, next.version, next.updatedAt);
      const result = next;
      this.db
        .prepare('INSERT INTO collaboration_operations(id,fingerprint,result) VALUES(?,?,?)')
        .run(operationId, fingerprint, JSON.stringify(result));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  }

  deleteDocument(docId: string): void {
    this.db.prepare('DELETE FROM collaboration_instructions WHERE scope=?').run(`doc:${docId}`);
  }
}
