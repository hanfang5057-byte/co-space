import { createDiagnostics } from './index.js';

// A page-local buffer only. Nothing is transmitted or persisted automatically.
const records = [];
const MAX_RECORDS = 100;
export function newRequestId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    if (!globalThis.crypto?.getRandomValues) return null;
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
  } catch { return null; }
}
const runtimeId = newRequestId();
const log = createDiagnostics({ host: 'browser', component: 'browser', runtimeId, sink: record => { records.push(record); if (records.length > MAX_RECORDS) records.shift(); } });
export function browserDiagnostic(event, fields) { log(event, fields); }
export function browserDiagnosticsSnapshot() { return records.map(record => ({ ...record })); }
