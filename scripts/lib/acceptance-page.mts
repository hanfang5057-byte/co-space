/** Validation for the exploratory acceptance page command payload. */

export const PAGE_OPERATIONS = [
  'open',
  'locate',
  'state',
  'click',
  'type',
  'wait',
  'screenshot',
] as const;

export type AcceptancePageCommand =
  | { op: 'open'; kind: 'popup' | 'review' | 'synthetic' }
  | { op: 'locate'; kind: 'popup' | 'review' }
  | { op: 'state'; target: string }
  | { op: 'click'; target: string; selector: string }
  | { op: 'type'; target: string; selector: string; text: string }
  | { op: 'wait'; target: string; selector?: string; text?: string; timeoutMs: number }
  | { op: 'screenshot'; target: string; name: string };

const targetPattern = /^[A-Fa-f0-9]{8,64}$/;
const controlPattern = /[\u0000-\u001f\u007f]/;
const namePattern = /^[a-z0-9][a-z0-9_-]{0,40}$/;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

function only(row: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(row).every((key) => keys.includes(key));
}

function target(value: unknown): string | undefined {
  return typeof value === 'string' && targetPattern.test(value) ? value : undefined;
}

function selector(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    !controlPattern.test(value)
    ? value
    : undefined;
}

function text(value: unknown, allowEmpty = false): string | undefined {
  return typeof value === 'string' &&
    value.length <= 2000 &&
    !controlPattern.test(value) &&
    (allowEmpty || value.length > 0)
    ? value
    : undefined;
}

/** Parse one JSON payload; anything unexpected is rejected rather than defaulted. */
export function parsePageCommand(value: unknown): AcceptancePageCommand | undefined {
  const row = record(value);
  if (!row || typeof row.op !== 'string') return;
  if (row.op === 'open') {
    if (!only(row, ['op', 'kind'])) return;
    return row.kind === 'popup' || row.kind === 'review' || row.kind === 'synthetic'
      ? { op: 'open', kind: row.kind }
      : undefined;
  }
  if (row.op === 'locate') {
    if (!only(row, ['op', 'kind'])) return;
    return row.kind === 'popup' || row.kind === 'review'
      ? { op: 'locate', kind: row.kind }
      : undefined;
  }
  const id = target(row.target);
  if (!id) return;
  if (row.op === 'state') {
    if (!only(row, ['op', 'target'])) return;
    return { op: 'state', target: id };
  }
  if (row.op === 'click') {
    if (!only(row, ['op', 'target', 'selector'])) return;
    const selected = selector(row.selector);
    return selected ? { op: 'click', target: id, selector: selected } : undefined;
  }
  if (row.op === 'type') {
    if (!only(row, ['op', 'target', 'selector', 'text'])) return;
    const selected = selector(row.selector);
    const typed = text(row.text, true);
    return selected && typed !== undefined
      ? { op: 'type', target: id, selector: selected, text: typed }
      : undefined;
  }
  if (row.op === 'screenshot') {
    if (!only(row, ['op', 'target', 'name'])) return;
    return typeof row.name === 'string' && namePattern.test(row.name)
      ? { op: 'screenshot', target: id, name: row.name }
      : undefined;
  }
  if (row.op === 'wait') {
    if (!only(row, ['op', 'target', 'selector', 'text', 'timeoutMs'])) return;
    const selected = row.selector === undefined ? undefined : selector(row.selector);
    const expected = row.text === undefined ? undefined : text(row.text);
    if ((row.selector !== undefined && !selected) || (row.text !== undefined && !expected)) return;
    if (!selected && !expected) return;
    const timeoutMs = row.timeoutMs ?? 5000;
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 100 ||
      timeoutMs > 30_000
    )
      return;
    return {
      op: 'wait',
      target: id,
      ...(selected ? { selector: selected } : {}),
      ...(expected ? { text: expected } : {}),
      timeoutMs,
    };
  }
}
