import { createDiagnostics, type DiagnosticRecord } from './index.ts';
import { createId } from '@cospace/id';

// A page-local buffer only. Nothing is transmitted or persisted automatically.
const records: DiagnosticRecord[] = [];
const MAX_RECORDS = 100;
export function newRequestId() {
  try {
    return createId();
  } catch {
    return null;
  }
}
const runtimeId = newRequestId();
const log = createDiagnostics({
  host: 'browser',
  component: 'browser',
  runtimeId,
  sink: (record) => {
    records.push(record);
    if (records.length > MAX_RECORDS) records.shift();
  },
});
export function browserDiagnostic(event: string, fields?: Record<string, unknown>): void {
  log(event, fields);
}
export function browserDiagnosticsSnapshot() {
  return records.map((record) => ({ ...record }));
}
