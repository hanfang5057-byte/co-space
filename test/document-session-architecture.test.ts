import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  assertDocumentSessionArchitecture,
  hostGlobalAccessViolations,
  DOCUMENT_SESSION_CONTROLLER_FILE,
  DOCUMENT_SESSION_STATE_FILE,
} from '../scripts/lib/document-session-architecture.mts';
import {
  createDocumentSessionState,
  openDocumentState,
  selectDocument,
  type DocumentSessionSnapshot,
} from '../packages/review-ui/src/document-session-state.ts';
import type { ReviewDocument } from '../packages/adapter-contract/src/index.ts';

const root = path.resolve(import.meta.dirname, '..');

let cachedSources: Promise<Array<{ file: string; source: string }>> | undefined;
async function sessionSources() {
  cachedSources ??= Promise.all([
    readFile(path.join(root, DOCUMENT_SESSION_CONTROLLER_FILE), 'utf8').then((source) => ({
      file: DOCUMENT_SESSION_CONTROLLER_FILE,
      source,
    })),
    readFile(path.join(root, DOCUMENT_SESSION_STATE_FILE), 'utf8').then((source) => ({
      file: DOCUMENT_SESSION_STATE_FILE,
      source,
    })),
  ]);
  return cachedSources;
}

test('the real controller and state modules pass the dependency and host-independence gate', async () => {
  assert.throws(
    () => assertDocumentSessionArchitecture([]),
    /missing document session controller/u,
  );
  const files = await sessionSources();
  assert.doesNotThrow(() => assertDocumentSessionArchitecture(files));
});

test('an accidental React, storage, kernel or host-runtime import is rejected by the gate', async () => {
  const files = await sessionSources();
  const controller = files[0]!;
  const mutations: Array<[string, string, RegExp]> = [
    ['React import', "import { useState } from 'react';\n", /forbidden dependency react/u],
    [
      'SQLite import',
      "import { openDatabase } from '@cospace/storage-sqlite';\n",
      /forbidden dependency @cospace\/storage-sqlite/u,
    ],
    [
      'IndexedDB import',
      "import { openDb } from '../../storage-indexeddb/index.ts';\n",
      /forbidden dependency/u,
    ],
    [
      'kernel internal import',
      "import { ReviewKernel } from '@cospace/review-core';\n",
      /forbidden dependency @cospace\/review-core/u,
    ],
    [
      'host runtime import',
      "import { adapter } from '../../adapters/dsh/index.ts';\n",
      /forbidden dependency/u,
    ],
  ];
  for (const [label, addition, expected] of mutations) {
    const mutated = files.map((file) =>
      file.file === DOCUMENT_SESSION_CONTROLLER_FILE
        ? { ...file, source: `${file.source}\n${addition}` }
        : file,
    );
    assert.throws(
      () => assertDocumentSessionArchitecture(mutated),
      expected,
      `${label} must be rejected`,
    );
  }
  // A missing state module is also a failed architecture check.
  assert.throws(
    () => assertDocumentSessionArchitecture([controller]),
    /missing document session state module/u,
  );
});

test('DOM and host globals are rejected unless declared locally by the bridge', async () => {
  const files = await sessionSources();
  const base = files[0]!;
  const domMutation = `${base.source}\nexport const leak = () => window.location.href + document.body.innerHTML;\n`;
  const violations = hostGlobalAccessViolations(DOCUMENT_SESSION_CONTROLLER_FILE, domMutation);
  assert.ok(violations.includes('window'));
  assert.ok(violations.includes('document'));
  const mutated = [{ file: DOCUMENT_SESSION_CONTROLLER_FILE, source: domMutation }, files[1]!];
  assert.throws(() => assertDocumentSessionArchitecture(mutated), /host globals/u);

  const chromeMutation = `${base.source}\nexport const send = () => chrome.runtime.sendMessage({});\n`;
  assert.throws(
    () =>
      assertDocumentSessionArchitecture([
        { file: DOCUMENT_SESSION_CONTROLLER_FILE, source: chromeMutation },
        files[1]!,
      ]),
    /host globals/u,
  );
  // A local binding with a DOM-like name is not a global access; the check
  // resolves declarations rather than matching a variable naming convention.
  assert.deepEqual(
    hostGlobalAccessViolations(
      DOCUMENT_SESSION_CONTROLLER_FILE,
      'const document = { title: "mine" }; export const title = document.title;\n',
    ),
    [],
  );
  const scopedMutation = `${base.source}
export function localDocument() {
  const document = { body: 'local' };
  return document.body;
}
export function globalDocument() {
  return document.body.innerHTML;
}
`;
  const scopedViolations = hostGlobalAccessViolations(
    DOCUMENT_SESSION_CONTROLLER_FILE,
    scopedMutation,
  );
  assert.deepEqual(
    scopedViolations,
    ['document'],
    'a local declaration in one function must not hide a global access in another scope',
  );
});

test('published snapshots reject mutation at compile time and at runtime', () => {
  const snapshot: DocumentSessionSnapshot = createDocumentSessionState();
  const compileOnly = (state: DocumentSessionSnapshot) => {
    // @ts-expect-error a published snapshot is read-only for UI consumers
    state.docId = 'tampered';
  };
  assert.equal(typeof compileOnly, 'function');
  assert.throws(() => {
    (snapshot as { docId: string | null }).docId = 'tampered';
  }, TypeError);
  const opened = openDocumentState(snapshot, 'doc-1');
  assert.equal(opened.load.status, 'loading');
  assert.ok(Object.isFrozen(snapshot));
  assert.throws(() => {
    (snapshot as { load: { status: string } }).load.status = 'ready';
  }, TypeError);

  const document: ReviewDocument = {
    id: 'doc-1',
    title: 'Doc',
    content: 'body',
    version: 0,
    revision: 1,
    createdAt: null,
    updatedAt: null,
    suggestions: [],
    comments: [],
  };
  assert.equal(selectDocument(snapshot), null);
  assert.equal(document.id, 'doc-1');
});

test('host globals remain rejected through globalThis property and computed access', async () => {
  const source = await readFile(path.join(root, DOCUMENT_SESSION_CONTROLLER_FILE), 'utf8');
  const viaGlobalThis = `${source}
export function leak() {
  return [
    globalThis.document,
    globalThis.localStorage,
    globalThis.indexedDB,
    globalThis.window,
    globalThis['navigator'],
  ];
}
`;
  assert.deepEqual(
    hostGlobalAccessViolations(DOCUMENT_SESSION_CONTROLLER_FILE, viaGlobalThis).sort(),
    ['document', 'indexedDB', 'localStorage', 'navigator', 'window'],
  );
  assert.deepEqual(
    hostGlobalAccessViolations(
      DOCUMENT_SESSION_CONTROLLER_FILE,
      "const globalThis = { document: 'local' }; export const value = globalThis.document;\n",
    ),
    [],
    'a locally shadowed globalThis is not a host access',
  );
});
