import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { reviewedHead } from './pr-rules.mts';

export const EVIDENCE_SECTION_START = '<!-- cospace-evidence-section-start -->';
export const EVIDENCE_SECTION_END = '<!-- cospace-evidence-section-end -->';
export const EVIDENCE_START = '<!-- cospace-evidence-start -->';
export const EVIDENCE_END = '<!-- cospace-evidence-end -->';

const sha40 = /^[a-f0-9]{40}$/u;
const sha64 = /^[a-f0-9]{64}$/u;

export type AcceptanceStatus = 'passed' | 'failed' | 'skipped' | 'human';
export type TestStatus = 'passed' | 'failed' | 'skipped' | 'not_run';

export interface AcceptanceItem {
  criterion: string;
  status: AcceptanceStatus;
  evidence?: string;
  owner?: string;
  missing?: string;
}
export interface TestResult {
  name: string;
  status: TestStatus;
  command?: string;
  detail?: string;
}
export interface UncoveredItem {
  item: string;
  owner: string;
  missing: string;
}
export interface DeliveryEvidence {
  version: 2;
  pr: number;
  head: string;
  base: string;
  patch: string;
  acceptance: AcceptanceItem[];
  tests: TestResult[];
  uncovered: UncoveredItem[];
  risks: string[];
  derivedFrom?: { head: string; base: string; patch: string };
}

export interface EvidenceBinding {
  pr?: number;
  head: string;
  base: string;
}

export interface HumanTodo {
  owner: string;
  missing: string;
}

export type EvidenceState =
  'missing' | 'stale' | 'incomplete' | 'human_pending' | 'complete' | 'legacy';

export interface EvidenceAssessment {
  state: EvidenceState;
  source: 'evidence' | 'legacy' | 'none';
  head?: string;
  base?: string;
  patch?: string;
  digest?: string;
  problems: string[];
  human: HumanTodo[];
}

const human = (owner: string, missing: string): HumanTodo => ({
  owner: owner.trim(),
  missing: missing.trim(),
});

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function fail(problems: string[], message: string) {
  if (!problems.includes(message)) problems.push(message);
}
function stringList(value: unknown, label: string, problems: string[], { nonEmpty = false } = {}) {
  if (!Array.isArray(value)) {
    fail(problems, `Missing ${label}`);
    return [];
  }
  const result: string[] = [];
  for (const item of value) {
    const parsed = text(item);
    if (!parsed) fail(problems, `${label} contains an empty entry`);
    else result.push(parsed);
  }
  if (nonEmpty && result.length === 0) fail(problems, `Missing ${label}`);
  return result;
}

export function evidenceDigest(evidence: unknown) {
  return createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
}

/** Validate an untrusted evidence payload. Unknown fields are ignored only after type checks. */
export function validateEvidence(value: unknown): {
  evidence?: DeliveryEvidence;
  problems: string[];
} {
  const problems: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { problems: ['Evidence must be an object'] };
  const row = value as Record<string, unknown>;
  if (row.version !== 2) problems.push('Unsupported evidence version');
  const pr = row.pr;
  if (typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr <= 0)
    problems.push('Evidence must bind a pull request number');
  const head = text(row.head);
  const base = text(row.base);
  const patch = text(row.patch);
  if (!sha40.test(head)) problems.push('Evidence must bind a 40-character head SHA');
  if (!sha40.test(base)) problems.push('Evidence must bind a 40-character base SHA');
  if (!sha64.test(patch)) problems.push('Evidence must bind a patch fingerprint');
  const acceptanceRaw = row.acceptance;
  const acceptance: AcceptanceItem[] = [];
  if (!Array.isArray(acceptanceRaw) || acceptanceRaw.length === 0)
    problems.push('Missing acceptance checklist');
  else {
    for (const [index, item] of acceptanceRaw.entries()) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        problems.push(`Acceptance item ${index + 1} is invalid`);
        continue;
      }
      const entry = item as Record<string, unknown>;
      const criterion = text(entry.criterion);
      const status = text(entry.status);
      if (!criterion) problems.push(`Acceptance item ${index + 1} needs a criterion`);
      if (!['passed', 'failed', 'skipped', 'human'].includes(status)) {
        problems.push(`Acceptance item ${index + 1} has an invalid status`);
        continue;
      }
      const evidence = text(entry.evidence);
      if (status === 'passed' && !evidence)
        problems.push(`Acceptance item ${index + 1} is marked passed without evidence`);
      if (status === 'failed') problems.push(`Acceptance item ${index + 1} failed`);
      if (status === 'skipped') problems.push(`Acceptance item ${index + 1} was skipped`);
      const owner = text(entry.owner);
      const missing = text(entry.missing);
      if (status === 'human') {
        if (!owner) problems.push(`Acceptance item ${index + 1} needs an owner`);
        if (!missing) problems.push(`Acceptance item ${index + 1} needs the missing human check`);
      }
      acceptance.push({
        criterion,
        status: status as AcceptanceStatus,
        ...(evidence ? { evidence } : {}),
        ...(owner ? { owner } : {}),
        ...(missing ? { missing } : {}),
      });
    }
  }
  const testsRaw = row.tests;
  const tests: TestResult[] = [];
  if (!Array.isArray(testsRaw) || testsRaw.length === 0) problems.push('Missing test results');
  else {
    for (const [index, item] of testsRaw.entries()) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        problems.push(`Test result ${index + 1} is invalid`);
        continue;
      }
      const entry = item as Record<string, unknown>;
      const name = text(entry.name);
      const status = text(entry.status);
      const command = text(entry.command);
      const detail = text(entry.detail);
      if (!name) problems.push(`Test result ${index + 1} needs a name`);
      if (!['passed', 'failed', 'skipped', 'not_run'].includes(status)) {
        problems.push(`Test result ${index + 1} has an invalid status`);
        continue;
      }
      if (status !== 'passed') {
        problems.push(`Test did not pass: ${name || 'test ' + (index + 1)} (${status})`);
      } else if (!command && !detail) {
        problems.push(`Test ${name} needs a command or result detail`);
      }
      tests.push({
        name,
        status: status as TestStatus,
        ...(command ? { command } : {}),
        ...(detail ? { detail } : {}),
      });
    }
  }
  const uncoveredRaw = row.uncovered;
  const uncovered: UncoveredItem[] = [];
  if (!Array.isArray(uncoveredRaw)) problems.push('Missing uncovered items list');
  else {
    for (const [index, item] of uncoveredRaw.entries()) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        problems.push(`Uncovered item ${index + 1} is invalid`);
        continue;
      }
      const entry = item as Record<string, unknown>;
      const name = text(entry.item);
      const owner = text(entry.owner);
      const missing = text(entry.missing);
      if (!name) problems.push(`Uncovered item ${index + 1} needs a description`);
      if (!owner) problems.push(`Uncovered item ${index + 1} needs an owner`);
      if (!missing) problems.push(`Uncovered item ${index + 1} needs what is missing`);
      uncovered.push({ item: name, owner, missing });
    }
  }
  const risks = stringList(row.risks, 'risks', problems, { nonEmpty: true });
  let derivedFrom: DeliveryEvidence['derivedFrom'];
  if (row.derivedFrom !== undefined) {
    if (!row.derivedFrom || typeof row.derivedFrom !== 'object' || Array.isArray(row.derivedFrom)) {
      problems.push('Invalid derivedFrom binding');
    } else {
      const derived = row.derivedFrom as Record<string, unknown>;
      const dHead = text(derived.head);
      const dBase = text(derived.base);
      const dPatch = text(derived.patch);
      if (!sha40.test(dHead) || !sha40.test(dBase) || !sha64.test(dPatch))
        problems.push('Invalid derivedFrom binding');
      else derivedFrom = { head: dHead, base: dBase, patch: dPatch };
    }
  }
  const encoded = JSON.stringify(value);
  if (encoded.includes('<!--') || encoded.includes('-->'))
    problems.push('Evidence must not contain HTML comment delimiters');
  if (problems.length) return { problems };
  return {
    evidence: {
      version: 2,
      pr: pr as number,
      head,
      base,
      patch,
      acceptance,
      tests,
      uncovered,
      risks,
      ...(derivedFrom ? { derivedFrom } : {}),
    },
    problems,
  };
}

function humanTodos(evidence: DeliveryEvidence): HumanTodo[] {
  const todos: HumanTodo[] = [];
  for (const item of evidence.acceptance) {
    if (item.status === 'human' && item.owner && item.missing)
      todos.push(human(item.owner, item.missing));
  }
  for (const item of evidence.uncovered) todos.push(human(item.owner, item.missing));
  return todos;
}

export function extractEvidence(body: string): unknown | undefined {
  const starts = [...body.matchAll(/<!-- cospace-evidence-start -->/gu)].length;
  const ends = [...body.matchAll(/<!-- cospace-evidence-end -->/gu)].length;
  if (starts === 0 && ends === 0) return undefined;
  if (starts !== 1 || ends !== 1) throw new Error('Ambiguous evidence markers');
  const start = body.indexOf(EVIDENCE_START);
  const end = body.indexOf(EVIDENCE_END);
  if (start < 0 || end < start) throw new Error('Malformed evidence markers');
  const middle = body.slice(start + EVIDENCE_START.length, end).trim();
  if (middle.includes(EVIDENCE_START) || middle.includes(EVIDENCE_END))
    throw new Error('Ambiguous evidence markers');
  return JSON.parse(middle) as unknown;
}

/** Assess the evidence visible in a pull request body for the current candidate. */
export function assessEvidence(body: string, binding: EvidenceBinding): EvidenceAssessment {
  let parsed: unknown;
  try {
    parsed = extractEvidence(body);
  } catch (error) {
    return {
      state: 'incomplete',
      source: 'evidence',
      problems: [error instanceof Error ? error.message : 'Malformed evidence record'],
      human: [],
    };
  }
  if (parsed !== undefined) {
    const { evidence, problems } = validateEvidence(parsed);
    if (!evidence) {
      return { state: 'incomplete', source: 'evidence', problems, human: [] };
    }
    const boundProblems: string[] = [];
    if (binding.pr !== undefined && evidence.pr !== binding.pr)
      boundProblems.push(`Evidence is bound to pull request #${evidence.pr}`);
    if (evidence.head !== binding.head)
      boundProblems.push('Evidence is bound to a different head SHA');
    if (evidence.base !== binding.base)
      boundProblems.push('Evidence is bound to a different base SHA');
    if (boundProblems.length) {
      return {
        state: 'stale',
        source: 'evidence',
        head: evidence.head,
        base: evidence.base,
        patch: evidence.patch,
        digest: evidenceDigest(evidence),
        problems: boundProblems,
        human: [],
      };
    }
    const human = humanTodos(evidence);
    return {
      state: problems.length ? 'incomplete' : human.length ? 'human_pending' : 'complete',
      source: 'evidence',
      head: evidence.head,
      base: evidence.base,
      patch: evidence.patch,
      digest: evidenceDigest(evidence),
      problems,
      human,
    };
  }
  const legacyMarker = body.includes('<!-- cospace-reviewed ');
  if (legacyMarker) {
    const base = /\*\*reviewedBase\*\*\s*\n\s*([a-f0-9]{40})/u.exec(body)?.[1];
    const stale: string[] = [];
    if (!reviewedHead(body, binding.head)) stale.push('Legacy receipt is for a different head SHA');
    if (!base || base !== binding.base)
      stale.push('Legacy receipt is bound to a different base SHA');
    if (stale.length)
      return {
        state: 'stale',
        source: 'legacy',
        ...(base ? { base } : {}),
        problems: stale,
        human: [],
      };
    const digest = createHash('sha256').update(body.trimEnd()).digest('hex');
    return {
      state: 'legacy',
      source: 'legacy',
      head: binding.head,
      base: binding.base,
      digest,
      problems: [],
      human: [],
    };
  }
  return {
    state: 'missing',
    source: 'none',
    problems: ['Delivery evidence is missing'],
    human: [],
  };
}

export function evidenceAllowsMerge(assessment: EvidenceAssessment, approved: boolean) {
  if (assessment.state === 'complete' || assessment.state === 'legacy') return true;
  return assessment.state === 'human_pending' && approved;
}

export function completeEvidence(
  input: unknown,
  binding: { pr: number; head: string; base: string; patch: string },
): DeliveryEvidence {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('Expected an evidence object');
  const row = input as Record<string, unknown>;
  const candidate = {
    version: 2,
    pr: binding.pr,
    head: binding.head,
    base: binding.base,
    patch: binding.patch,
    acceptance: row.acceptance,
    tests: row.tests,
    uncovered: row.uncovered,
    risks: row.risks,
    ...(row.derivedFrom !== undefined ? { derivedFrom: row.derivedFrom } : {}),
  };
  const result = validateEvidence(candidate);
  if (!result.evidence) throw new Error(result.problems.join('; '));
  return result.evidence;
}

function visibleEvidence(evidence: DeliveryEvidence) {
  const lines = [
    EVIDENCE_SECTION_START,
    '### Delivery evidence',
    '',
    `Bound to #${evidence.pr}, head \`${evidence.head}\`, base \`${evidence.base}\`, patch \`${evidence.patch}\`.`,
    ...(evidence.derivedFrom
      ? [
          `Carried from identical patch at head \`${evidence.derivedFrom.head}\` and base \`${evidence.derivedFrom.base}\`; no new test run is claimed.`,
        ]
      : []),
    '',
    '**Acceptance**',
    ...evidence.acceptance.map(
      (item) =>
        `- ${item.status === 'passed' ? '[x]' : '[' + item.status + ']'} ${item.criterion}` +
        (item.evidence ? ` — ${item.evidence}` : '') +
        (item.status === 'human' ? ` — owner ${item.owner}, missing ${item.missing}` : ''),
    ),
    '',
    '**Tests**',
    ...evidence.tests.map(
      (item) =>
        `- ${item.status}: ${item.name}` +
        (item.command ? ` (\`${item.command}\`)` : '') +
        (item.detail ? ` — ${item.detail}` : ''),
    ),
    '',
    '**Uncovered**',
    ...(evidence.uncovered.length
      ? evidence.uncovered.map(
          (item) => `- ${item.item} — owner ${item.owner}, missing ${item.missing}`,
        )
      : ['- none']),
    '',
    '**Risks**',
    ...evidence.risks.map((risk) => `- ${risk}`),
    EVIDENCE_SECTION_END,
    EVIDENCE_START,
    JSON.stringify(evidence, null, 2),
    EVIDENCE_END,
  ];
  return lines.join('\n');
}

/** Replace any previous evidence or legacy review receipt with the current record. */
export function withEvidence(body: string, evidence: DeliveryEvidence) {
  let base = body
    .replace(new RegExp(`\\n?${EVIDENCE_SECTION_START}[\\s\\S]*?${EVIDENCE_END}`, 'u'), '')
    .replace(/\n?<!-- cospace-review-start -->[\s\S]*?<!-- cospace-reviewed [a-f0-9]{40} -->/u, '')
    .trimEnd();
  if (base.includes(EVIDENCE_START) || base.includes('<!-- cospace-review-start -->'))
    throw new Error('Ambiguous prior evidence receipt');
  base = base ? base + '\n\n' : '';
  return base + visibleEvidence(evidence);
}

/** Rebind complete evidence to a new head/base with the same patch, without claiming new runs. */
export function carryForwardEvidence(
  previous: DeliveryEvidence,
  binding: { pr: number; head: string; base: string; patch: string },
): DeliveryEvidence | null {
  if (previous.patch !== binding.patch) return null;
  if (previous.pr !== binding.pr) return null;
  if (previous.head === binding.head && previous.base === binding.base) return previous;
  const carried: DeliveryEvidence = {
    version: 2,
    pr: binding.pr,
    head: binding.head,
    base: binding.base,
    patch: binding.patch,
    acceptance: previous.acceptance,
    tests: previous.tests,
    uncovered: previous.uncovered,
    risks: previous.risks,
    derivedFrom: { head: previous.head, base: previous.base, patch: previous.patch },
  };
  const result = validateEvidence(carried);
  return result.evidence ?? null;
}

export function sameEvidence(a: DeliveryEvidence, b: DeliveryEvidence) {
  return isDeepStrictEqual(a, b);
}

/** Read a validated evidence record from a body for an exact binding. */
export function evidenceFromBody(body: string, binding: EvidenceBinding): DeliveryEvidence | null {
  let parsed: unknown;
  try {
    parsed = extractEvidence(body);
  } catch {
    return null;
  }
  const { evidence } = validateEvidence(parsed);
  if (!evidence) return null;
  if (binding.pr !== undefined && evidence.pr !== binding.pr) return null;
  if (evidence.head !== binding.head || evidence.base !== binding.base) return null;
  return evidence;
}
