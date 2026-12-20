/** Scenario selection and sanitized result records for the Companion round trip. */
import { createHash } from 'node:crypto';

export const E2E_SCENARIOS = ['mcp', 'popup', 'sidebar', 'suggestions', 'offline'] as const;

export type E2EScenario = (typeof E2E_SCENARIOS)[number];
export type E2EStatus = 'passed' | 'failed' | 'blocked';
export type E2EAssertionStatus = 'passed' | 'failed';

const ENVIRONMENT_ASSERTIONS = ['environment.register_host', 'environment.initialize_mcp'] as const;

/** Assertions that every selected scenario performs before it can be accepted. */
export const SCENARIO_ASSERTIONS: Readonly<Record<E2EScenario, readonly string[]>> = {
  mcp: ['mcp.create_document', 'mcp.preview_guard', 'mcp.standalone_render'],
  popup: [
    'popup.create_document',
    'popup.open',
    'popup.list_document',
    'popup.doctor',
    'popup.bridge_version',
    'popup.click_document',
    'popup.open_review',
    'popup.render_review',
  ],
  sidebar: [
    'sidebar.create_document',
    'sidebar.standalone_render',
    'sidebar.extension_review',
    'sidebar.open_editor',
    'sidebar.scope',
    'sidebar.edit_sync',
    'sidebar.preferences',
    'sidebar.reload_and_export',
    'sidebar.version_conflict',
    'sidebar.comments',
  ],
  suggestions: [
    'suggestions.create_document',
    'suggestions.standalone_render',
    'suggestions.open_editor',
    'suggestions.comments',
    'suggestions.preview_snapshot',
    'suggestions.accept',
  ],
  offline: [
    'offline.create_document',
    'offline.stop',
    'offline.doctor_host_offline',
    'offline.preview_closed',
    'offline.extension_offline',
    'offline.reconnect',
    'offline.doctor_reconnected',
  ],
};

export interface E2EAssertion {
  name: string;
  status: E2EAssertionStatus;
}

export interface E2EEvidence {
  name: string;
  sha256: string;
}

export interface E2EScenarioReport {
  version: 1;
  scenario: string;
  status: E2EStatus;
  reason: string;
  assertions: E2EAssertion[];
  evidence: E2EEvidence[];
}

const scenarioPattern = /^[a-z0-9][a-z0-9_.:+-]{0,100}$/u;
const assertionPattern = /^[a-z0-9][a-z0-9_.:-]{0,100}$/u;
const evidencePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/u;
const reasonPattern = /^[a-z][a-z0-9_]{0,60}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

/** Select independent scenarios from the environment or command-line arguments. */
export function selectScenarios(
  args: readonly string[],
  environment: Record<string, string | undefined> = process.env,
): E2EScenario[] {
  const requested: string[] = [];
  const fromEnvironment = environment.COSPACE_E2E_SCENARIO?.trim();
  if (fromEnvironment) requested.push(...fromEnvironment.split(','));
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] ?? '';
    if (argument === '--scenario' || argument === '--scenarios') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) throw new Error('Missing scenario name');
      requested.push(...value.split(','));
      index++;
    } else if (argument.startsWith('--scenario=')) {
      requested.push(...argument.slice('--scenario='.length).split(','));
    } else {
      throw new Error('Unknown argument');
    }
  }
  const names = requested.map((name) => name.trim()).filter(Boolean);
  if (!names.length) return [...E2E_SCENARIOS];
  if (names.includes('all')) {
    if (names.length !== 1) throw new Error('all cannot be combined with other scenarios');
    return [...E2E_SCENARIOS];
  }
  const selected = new Set<E2EScenario>();
  for (const name of names) {
    if (!(E2E_SCENARIOS as readonly string[]).includes(name))
      throw new Error('Unknown scenario: ' + name);
    selected.add(name as E2EScenario);
  }
  return E2E_SCENARIOS.filter((scenario) => selected.has(scenario));
}

/** Stable report label for the selected scenario set. */
export function scenarioLabel(selected: readonly E2EScenario[]) {
  if (selected.length === E2E_SCENARIOS.length) return 'all';
  if (selected.length === 1) return selected[0] ?? '';
  return selected.join('+');
}

function parseScenarioLabel(label: string): E2EScenario[] | null {
  if (label === 'all') return [...E2E_SCENARIOS];
  const requested = label.split('+');
  if (
    requested.length === 0 ||
    new Set(requested).size !== requested.length ||
    requested.some((name) => !(E2E_SCENARIOS as readonly string[]).includes(name))
  )
    return null;
  const selected = E2E_SCENARIOS.filter((name) => requested.includes(name));
  return scenarioLabel(selected) === label ? selected : null;
}

/** Assertions required for a canonical scenario label, or null for an invalid label. */
export function requiredAssertions(label: string): readonly string[] | null {
  const selected = parseScenarioLabel(label);
  if (!selected) return null;
  return [
    ...ENVIRONMENT_ASSERTIONS,
    ...selected.flatMap((scenario) => SCENARIO_ASSERTIONS[scenario]),
  ];
}

/** Digest each assertion without retaining document content, URLs or browser logs. */
export function assertionEvidence(
  scenario: string,
  assertions: readonly E2EAssertion[],
): E2EEvidence[] {
  return assertions.map((assertion, index) => ({
    name: 'assertion-' + (index + 1),
    sha256: createHash('sha256')
      .update(JSON.stringify({ scenario, name: assertion.name, status: assertion.status }))
      .digest('hex'),
  }));
}

/** Build the private scenario result indexed by the acceptance lifecycle report. */
export function buildScenarioReport(
  scenario: string,
  status: E2EStatus,
  reason: string,
  assertions: readonly E2EAssertion[],
): E2EScenarioReport {
  if (!scenarioPattern.test(scenario)) throw new Error('Invalid scenario label');
  if (!['passed', 'failed', 'blocked'].includes(status)) throw new Error('Invalid scenario status');
  if (!reasonPattern.test(reason)) throw new Error('Invalid scenario reason');
  const checked = assertions.map((assertion) => {
    if (!assertionPattern.test(assertion.name) || !['passed', 'failed'].includes(assertion.status))
      throw new Error('Invalid scenario assertion');
    return { name: assertion.name, status: assertion.status };
  });
  const report: E2EScenarioReport = {
    version: 1,
    scenario,
    status,
    reason,
    assertions: checked,
    evidence: assertionEvidence(scenario, checked),
  };
  if (!validateScenarioReport(report)) throw new Error('Invalid scenario report');
  return report;
}

/** Validate a persisted scenario report at the acceptance boundary. */
export function validateScenarioReport(value: unknown): E2EScenarioReport | null {
  const row = record(value);
  if (!row || row.version !== 1) return null;
  if (
    typeof row.scenario !== 'string' ||
    !scenarioPattern.test(row.scenario) ||
    typeof row.status !== 'string' ||
    !['passed', 'failed', 'blocked'].includes(row.status) ||
    typeof row.reason !== 'string' ||
    !reasonPattern.test(row.reason) ||
    !Array.isArray(row.assertions) ||
    row.assertions.length > 200 ||
    !Array.isArray(row.evidence) ||
    row.evidence.length > 200
  )
    return null;
  const required = requiredAssertions(row.scenario);
  if (!required) return null;
  const assertions: E2EAssertion[] = [];
  const names = new Set<string>();
  for (const item of row.assertions) {
    const assertion = record(item);
    if (
      !assertion ||
      typeof assertion.name !== 'string' ||
      !assertionPattern.test(assertion.name) ||
      typeof assertion.status !== 'string' ||
      !['passed', 'failed'].includes(assertion.status) ||
      names.has(assertion.name)
    )
      return null;
    names.add(assertion.name);
    assertions.push({ name: assertion.name, status: assertion.status as E2EAssertionStatus });
  }
  const evidence: E2EEvidence[] = [];
  for (const item of row.evidence) {
    const entry = record(item);
    if (
      !entry ||
      typeof entry.name !== 'string' ||
      !evidencePattern.test(entry.name) ||
      typeof entry.sha256 !== 'string' ||
      !digestPattern.test(entry.sha256)
    )
      return null;
    evidence.push({ name: entry.name, sha256: entry.sha256 });
  }
  const expectedEvidence = assertionEvidence(row.scenario, assertions);
  if (
    evidence.length !== expectedEvidence.length ||
    evidence.some(
      (entry, index) =>
        entry.name !== expectedEvidence[index]?.name ||
        entry.sha256 !== expectedEvidence[index]?.sha256,
    )
  )
    return null;
  const failed = assertions.filter((assertion) => assertion.status === 'failed').length;
  if (row.status === 'passed') {
    if (
      failed !== 0 ||
      assertions.length !== required.length ||
      required.some((name) => !names.has(name)) ||
      assertions.some((assertion) => !required.includes(assertion.name))
    )
      return null;
  } else if (row.status === 'failed') {
    if (failed === 0) return null;
  }
  return {
    version: 1,
    scenario: row.scenario,
    status: row.status as E2EStatus,
    reason: row.reason,
    assertions,
    evidence,
  };
}
