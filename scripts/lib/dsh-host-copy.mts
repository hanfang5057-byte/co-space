/**
 * Candidate-package README statements that must match the candidate's
 * `engines.dsh` floor. Public README/site copy describes the published release
 * and is intentionally not validated against an unreleased candidate floor.
 */
export const CANDIDATE_DSH_README = 'adapters/dsh/README.md';

const STATEMENTS = [
  /Requires DSH `[^`]+` or later/,
  /Verified on `[^`]+` through `[^`]+`/,
  /Hosts older than `[^`]+` are rejected/,
] as const;

function hasHostStatements(text: string): boolean {
  return STATEMENTS.every((statement) => statement.test(text));
}

/** Rewrite the candidate README host statements to one floor. */
export function syncCandidateReadme(text: string, floor: string): string {
  if (!hasHostStatements(text))
    throw new Error('candidate README is missing DSH host support statements');
  return text
    .replace(/(Requires DSH `)[^`]+(` or later)/, `$1${floor}$2`)
    .replace(/(Verified on `)[^`]+(` through `)[^`]+(`)/, `$1${floor}$2${floor}$3`)
    .replace(/(Hosts older than `)[^`]+(` are rejected)/, `$1${floor}$2`);
}

/** Reasons a candidate README does not match the candidate floor. */
export function candidateReadmeProblems(text: string, floor: string): string[] {
  if (!hasHostStatements(text)) return ['candidate README is missing DSH host support statements'];
  return syncCandidateReadme(text, floor) === text
    ? []
    : [`candidate README does not match DSH floor ${floor}`];
}
