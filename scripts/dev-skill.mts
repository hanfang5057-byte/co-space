/**
 * Refresh the CoSpace skill installed for local Agents from the generated contract.
 *
 * The skill text is generated from `packages/agent-contract`; the Companion and the
 * installers only deliver it, and nothing in the dev loop used to rewrite an installed
 * copy. This command refreshes every installed copy, because a stale skill changes what
 * the Agent does: an edited copy is replaced too and its previous text is kept beside
 * `SKILL.md`. It never creates an install that was not there.
 *
 * Usage:
 *   node scripts/dev-skill.mts                    # update outdated copies, report the rest
 *   node scripts/dev-skill.mts --check            # report only; exit 1 when a copy is outdated
 *   node scripts/dev-skill.mts --agent workbuddy  # one Agent
 *   node scripts/dev-skill.mts --all              # also list Agents with no copy installed
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';
import {
  SKILL_AGENTS,
  skillDirectoryForAgent,
  type SkillAgent,
} from '../apps/agent-co-space/skill-agents.ts';
import {
  inspectSkillInstall,
  installSkill,
  type SkillInstallState,
} from '../apps/agent-co-space/skill-lifecycle.ts';

/** One Agent skill directory the generated skill can be compared against. */
export interface SkillTarget {
  /** Supported Agent id that owns the directory. */
  agent: SkillAgent;
  /** Absolute skill directory, normally `<agent home>/skills/cospace-review`. */
  directory: string;
  /** Relationship between the installed copy and the generated skill. */
  state: SkillInstallState;
}

/** What a sync did, or would do, for one target. */
export type SkillSyncOutcome = 'current' | 'updated' | 'replaced' | 'would-update' | 'left-alone';

/** One target and the outcome of syncing it. */
export interface SkillSyncResult extends SkillTarget {
  /** Action taken, or the action `--check` would take. */
  outcome: SkillSyncOutcome;
}

/** Inputs shared by target discovery and the sync itself. */
export interface SkillSyncOptions {
  /** Home directory holding Agent configuration; defaults to the current user's. */
  homeDirectory?: string;
  /** Agents to inspect; defaults to every supported Agent. */
  agents?: readonly SkillAgent[];
  /** Whether to write updates; false reports what would change. */
  apply: boolean;
}

/** Parsed command line for {@link main}. */
export type DevSkillCommand =
  | {
      kind: 'run';
      /** Agents to inspect. */
      agents: readonly SkillAgent[];
      /** Whether outdated copies may be rewritten. */
      apply: boolean;
      /** Whether Agents with no installed copy are listed too. */
      listMissing: boolean;
    }
  | { kind: 'help' }
  | { kind: 'error'; message: string };

const USAGE = `[dev:skill] usage: npm run dev:skill -- [--agent <agent>] [--all] [--check]
  --agent <agent>  one of: ${SKILL_AGENTS.join(', ')}
  --all            also list Agents with no CoSpace skill installed
  --check          report drift and exit 1 instead of updating copies`;

/** Inspect every selected Agent's skill directory against the generated text. */
export async function collectSkillTargets(
  desired: string,
  options: SkillSyncOptions,
): Promise<SkillTarget[]> {
  const agents = options.agents ?? SKILL_AGENTS;
  const targets: SkillTarget[] = [];
  for (const agent of agents) {
    const directory = skillDirectoryForAgent(agent, options.homeDirectory);
    targets.push({ agent, directory, state: await inspectSkillInstall(directory, desired) });
  }
  return targets;
}

/**
 * Update every outdated, unedited copy of the generated skill.
 *
 * A copy counts as editable only when its install marker records the digest of the file
 * currently on disk; edited, unmanaged, missing and unsafe copies are left alone.
 */
export async function syncInstalledSkills(
  desired: string,
  options: SkillSyncOptions,
): Promise<SkillSyncResult[]> {
  const results: SkillSyncResult[] = [];
  for (const target of await collectSkillTargets(desired, options)) {
    switch (target.state) {
      case 'current':
        results.push({ ...target, outcome: 'current' });
        break;
      case 'unmanaged':
        if (options.apply) await installSkill(target.directory, desired);
        results.push({ ...target, outcome: 'current' });
        break;
      case 'outdated':
        if (!options.apply) {
          results.push({ ...target, outcome: 'would-update' });
          break;
        }
        await installSkill(target.directory, desired);
        results.push({ ...target, outcome: 'updated' });
        break;
      case 'modified':
        if (!options.apply) {
          results.push({ ...target, outcome: 'would-update' });
          break;
        }
        await installSkill(target.directory, desired, { replaceModified: true });
        results.push({ ...target, outcome: 'replaced' });
        break;
      default:
        results.push({ ...target, outcome: 'left-alone' });
        break;
    }
  }
  return results;
}

/**
 * Apply pending refreshes and return the Agents whose installed copy changed.
 *
 * Both dev watchers call this after a build; a copy that is already current, missing
 * or unsafe is not reported.
 */
export async function refreshInstalledSkills(
  desired: string,
  options: { homeDirectory?: string } = {},
): Promise<SkillAgent[]> {
  const results = await syncInstalledSkills(desired, {
    apply: true,
    homeDirectory: options.homeDirectory,
  });
  return results
    .filter((result) => result.outcome === 'updated' || result.outcome === 'replaced')
    .map((result) => result.agent);
}

/** Parse the command line; every other convention stays npm's. */
export function parseDevSkillOptions(argv: readonly string[]): DevSkillCommand {
  let agent: SkillAgent | undefined;
  let apply = true;
  let listMissing = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === '--help' || argument === '-h') return { kind: 'help' };
    if (argument === '--check') {
      apply = false;
      continue;
    }
    if (argument === '--all') {
      listMissing = true;
      continue;
    }
    let value: string | undefined;
    if (argument === '--agent') {
      value = argv[index + 1];
      if (value === undefined || value === '') {
        return { kind: 'error', message: '--agent needs an Agent id' };
      }
      index += 1;
    } else if (argument.startsWith('--agent=')) {
      value = argument.slice('--agent='.length);
      if (value === '') return { kind: 'error', message: '--agent needs an Agent id' };
    } else {
      return { kind: 'error', message: `unknown argument ${JSON.stringify(argument)}` };
    }
    if (agent !== undefined) return { kind: 'error', message: '--agent may be given only once' };
    if (!isSkillAgent(value)) {
      return {
        kind: 'error',
        message: `unknown Agent ${JSON.stringify(value)}; expected one of ${SKILL_AGENTS.join(', ')}`,
      };
    }
    agent = value;
  }
  return {
    kind: 'run',
    agents: agent === undefined ? SKILL_AGENTS : [agent],
    apply,
    listMissing,
  };
}

/** Whether a value names a supported Agent. */
function isSkillAgent(value: string): value is SkillAgent {
  return (SKILL_AGENTS as readonly string[]).includes(value);
}

/** One readable line for a sync outcome. */
function describe(result: SkillSyncResult): string {
  if (result.state === 'missing') return 'not installed';
  switch (result.outcome) {
    case 'current':
      return 'up to date';
    case 'updated':
      return 'updated';
    case 'replaced':
      return 'replaced (previous text kept beside SKILL.md)';
    case 'would-update':
      return result.state === 'modified'
        ? 'edited copy will be replaced (run without --check)'
        : 'outdated (run without --check to update)';
    case 'left-alone':
      return `left alone (${result.state})`;
  }
}

/** Run the command line and report every inspected directory. */
async function main(): Promise<void> {
  const command = parseDevSkillOptions(process.argv.slice(2));
  if (command.kind === 'help') {
    console.log(USAGE);
    return;
  }
  if (command.kind === 'error') {
    console.error(`[dev:skill] ${command.message}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const results = await syncInstalledSkills(cospaceReviewSkill(), {
    agents: command.agents,
    apply: command.apply,
  });
  const shown = results.filter((result) => result.state !== 'missing' || command.listMissing);
  if (shown.length === 0) {
    console.log(
      '[dev:skill] no CoSpace skill is installed for a supported Agent; run the installer to add one',
    );
    return;
  }
  for (const result of shown) console.log(`[dev:skill] ${result.agent}: ${describe(result)}`);
  const outdated = results.filter((result) => result.outcome === 'would-update');
  if (outdated.length > 0) {
    console.error(
      `[dev:skill] ${outdated.length} installed skill ${outdated.length === 1 ? 'copy is' : 'copies are'} outdated`,
    );
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(`[dev:skill] ${error instanceof Error ? error.message : 'unexpected failure'}`);
    process.exitCode = 1;
  });
}
