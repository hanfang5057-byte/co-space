import { createDiagnostics } from './index.ts';
import { createId } from '@cospace/id';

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
    const label = `[CoSpace diagnostics] ${record.event}`;
    if (record.level === 'error') console.error(label, record);
    else if (record.level === 'warn') console.warn(label, record);
  },
});
export function browserDiagnostic(event: string, fields?: Record<string, unknown>): void {
  log(event, fields);
}
