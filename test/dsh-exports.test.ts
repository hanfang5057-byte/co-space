import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportSpaceDocument } from '../adapters/dsh/client/exports.ts';
import type { SpaceExportFile } from '../packages/review-ui/src/export.ts';

const adapterWith = (save: (file: SpaceExportFile) => void) => ({
  reviewApi: { request: async () => ({ title: '周报', content: '# 周报\n\n正文' }) },
  files: {
    saveExport: async (file: SpaceExportFile) => {
      save(file);
      return true;
    },
  },
});

test('markdown export sends the accepted content through the host sink', async () => {
  const saved: SpaceExportFile[] = [];
  await exportSpaceDocument(
    adapterWith((file) => {
      saved.push(file);
    }),
    'doc-1',
    'md',
  );
  const file = saved[0]!;
  assert.ok(file.name.endsWith('.md'));
  assert.equal(file.type, 'text/markdown;charset=utf-8');
  assert.equal(new TextDecoder().decode(file.bytes), '# 周报\n\n正文');
});

test('word export sends a docx document', async () => {
  const saved: SpaceExportFile[] = [];
  await exportSpaceDocument(
    adapterWith((file) => {
      saved.push(file);
    }),
    'doc-1',
    'docx',
  );
  const file = saved[0]!;
  assert.ok(file.name.endsWith('.docx'));
  assert.equal(
    file.type,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  );
  assert.ok(file.bytes.length > 0);
});

test('an unwritable host or unknown format fails instead of reporting success', async () => {
  await assert.rejects(
    exportSpaceDocument(
      { reviewApi: { request: async () => null }, files: { saveExport: async () => true } },
      'doc-1',
      'md',
    ),
  );
  await assert.rejects(
    exportSpaceDocument(
      adapterWith(() => {}),
      'doc-1',
      'pdf',
    ),
  );
  const refusing = {
    reviewApi: { request: async () => ({ title: 'a', content: 'b' }) },
    files: { saveExport: async () => false },
  };
  await assert.rejects(exportSpaceDocument(refusing, 'doc-1', 'md'));
});
