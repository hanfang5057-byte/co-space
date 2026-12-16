import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { decode } from './delivery-store.mts';
import { numberId, record, run, string } from './github.mts';
import type { Task } from './delivery.mts';
import { canonicalActor, devIdentity, sandboxedCommand, type DevIdentity } from './identity.mts';

/** Only a confirmed writer receipt can authorize work. */
export function readState(raw: unknown) {
  const data = decode(raw);
  if (!data.adopted) throw Error('Inventory has not been adopted');
  const summary = record(record(raw).summary);
  if (
    !Array.isArray(summary.available) ||
    !Array.isArray(summary.unavailable) ||
    !Array.isArray(summary.rows)
  )
    throw Error('Missing summary');
  const available = summary.available.map(string);
  const unavailable = summary.unavailable.map(numberId);
  return { ...data, summary, rows: summary.rows.map(record), available, unavailable };
}
function state(identity: DevIdentity) {
  return readState(
    JSON.parse(
      identity.gh([
        'api',
        'repos/{owner}/{repo}/contents/delivery.json?ref=cospace-delivery-state',
        '-H',
        'Accept: application/vnd.github.raw+json',
      ]),
    ),
  );
}
export function select(data: ReturnType<typeof readState>, id?: string) {
  return data.tasks.find(
    (t) =>
      (!id || id === t.id) &&
      data.available.includes(t.id) &&
      !data.unavailable.includes(t.pr) &&
      !t.result &&
      t.until <= Date.now(),
  );
}
export function confirmed(data: ReturnType<typeof readState>, id: string, attempt: number) {
  const job = data.tasks.find((t) => t.id === id);
  if (
    !job ||
    data.unavailable.includes(job.pr) ||
    job.result ||
    !job.owner ||
    job.attempt !== attempt ||
    job.until <= Date.now()
  )
    throw Error('Lease no longer active');
  return job;
}
async function send(identity: DevIdentity, job: Task, action: string, evidence = '') {
  const request = randomUUID();
  identity.dispatchDelivery({
    action,
    task: job.id,
    attempt: String(job.attempt),
    request,
    evidence,
  });
  const until = Date.now() + 240000;
  while (Date.now() < until) {
    await delay(5000);
    const current = state(identity);
    for (const key of current.requests) {
      const fields: unknown = JSON.parse(key);
      if (
        !Array.isArray(fields) ||
        !string(fields[1]) ||
        fields[1] !== request ||
        fields[2] !== action ||
        fields[3] !== job.id ||
        fields[4] !== job.attempt
      )
        continue;
      if (canonicalActor(string(fields[0])) !== identity.actor()) continue;
      if (action === 'claim' || action === 'heartbeat') {
        const result = confirmed(current, job.id, job.attempt + Number(action === 'claim'));
        if (result.owner !== identity.actor()) throw Error('Owner mismatch');
        return result;
      }
      return current.tasks.find((t) => t.id === job.id);
    }
  }
  throw Error('Unconfirmed command. Inspect state and the Actions run before retrying.');
}
function ensure(identity: DevIdentity, job: Task) {
  const issue = String(numberId(job.issue));
  identity.fetch(process.cwd());
  return JSON.parse(
    run(process.execPath, ['scripts/agent/worktree.mts', 'ensure', issue]),
  ) as unknown;
}
/**
 * Task processes receive only a short-lived token file and public identity
 * metadata. Long-lived signing key variables are removed from both supported
 * key configurations and never cross this boundary.
 */
export function taskEnvironment(
  source: NodeJS.ProcessEnv,
  options: {
    actor: string;
    repository: string;
    appId: number;
    installationId: number;
    tokenFile: string;
    task: string;
    attempt: number;
  },
) {
  const env: NodeJS.ProcessEnv = {
    ...source,
    COSPACE_TASK: options.task,
    COSPACE_ATTEMPT: String(options.attempt),
    COSPACE_WORKER: options.actor,
    COSPACE_DEV_TOKEN_FILE: options.tokenFile,
    COSPACE_REPOSITORY: options.repository,
    COSPACE_ISSUE_AGENT_APP_ID: String(options.appId),
    COSPACE_ISSUE_AGENT_INSTALLATION_ID: String(options.installationId),
  };
  for (const key of [
    'COSPACE_ISSUE_AGENT_PRIVATE_KEY',
    'COSPACE_ISSUE_AGENT_PRIVATE_KEY_FILE',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GH_ENTERPRISE_TOKEN',
    'GITHUB_ENTERPRISE_TOKEN',
    'COSPACE_RELEASE_APP_PRIVATE_KEY',
    'LEDGER_ENV_PRIVATE_KEY',
    'COSAPCE_UPDATE_PRIVATE_KEY_PEM',
    'COSPACE_UPDATE_PRIVATE_KEY_PEM',
  ])
    delete env[key];
  return env;
}

function writeTaskToken(file: string, identity: DevIdentity) {
  const token = identity.token();
  const state = identity.lastTokenState();
  if (!state) throw Error('Missing supervisor credential');
  writeFileSync(file, JSON.stringify({ token, expiresAt: state.expiresAt }), {
    mode: 0o600,
  });
}

/** Run only a command explicitly supplied by the local operator, never issue text. */
export async function supervise(identity: DevIdentity, job: Task, command: string[]) {
  const [file, ...args] = command;
  if (!file) throw Error('Expected local command');
  const dir = mkdtempSync(join(tmpdir(), 'cospace-task-'));
  const tokenFile = join(dir, 'token.json');
  let child: ReturnType<typeof spawn> | undefined;
  try {
    writeTaskToken(tokenFile, identity);
    const sandboxed = sandboxedCommand(file, args, [
      ...(identity.config.privateKeyPath ? [identity.config.privateKeyPath] : []),
    ]);
    child = spawn(sandboxed.command, sandboxed.args, {
      stdio: 'inherit',
      env: taskEnvironment(process.env, {
        actor: identity.actor(),
        repository: identity.config.repository,
        appId: identity.config.appId,
        installationId: identity.config.installationId,
        tokenFile,
        task: job.id,
        attempt: job.attempt,
      }),
    });
    const stopped = new Promise<number>((resolve, reject) => {
      child!.once('error', reject);
      child!.once('exit', (code: number | null) => resolve(code ?? 1));
    });
    for (;;) {
      const timer = new AbortController();
      const code = await Promise.race<number | undefined>([
        stopped,
        delay(240000, undefined, { signal: timer.signal }).then(() => undefined),
      ]);
      timer.abort();
      if (code !== undefined) return { job, code };
      writeTaskToken(tokenFile, identity);
      await send(identity, job, 'heartbeat');
      writeTaskToken(tokenFile, identity);
    }
  } catch (error) {
    child?.kill();
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
async function main(args: string[]) {
  const [action = 'status', id, attempt, evidence] = args;
  if (action === 'preview' || action === 'readiness') {
    console.log(
      run(
        process.execPath,
        action === 'preview'
          ? ['scripts/agent/delivery-cli.mts', 'preview']
          : ['scripts/agent/batch.mts', 'readiness', String(numberId(Number(id)))],
      ),
    );
    return;
  }
  const identity = devIdentity({ cwd: process.cwd() });
  const data = state(identity);
  if (action === 'status') return { ...data.summary, tasks: data.tasks };
  if (action === 'inspect') {
    const pr = numberId(Number(id));
    return (
      data.rows.find((r) => r.pr === pr) ?? {
        pr,
        unavailable: data.unavailable.includes(pr),
        managed: false,
      }
    );
  }
  if (action === 'next' || action === 'work') {
    const next = select(data, id);
    if (action === 'next') return next ?? null;
    if (!next) throw Error('No available task');
    if (args.length > 2 && (attempt !== '--' || !evidence))
      throw Error('Expected work ID -- COMMAND');
    const job = await send(identity, next, 'claim');
    if (!job) throw Error('Claim retired');
    try {
      const tree = ['sync', 'audit', 'repair', 'verify', 'develop'].includes(job.kind)
        ? ensure(identity, job)
        : undefined;
      confirmed(state(identity), job.id, job.attempt);
      if (job.kind === 'retry_ci') {
        const row = data.rows.find((r) => r.pr === job.pr);
        const observation = record(row?.observation);
        if (
          observation.ci === 'infrastructure' &&
          observation.head === job.head &&
          numberId(observation.runAttempt) < 3
        ) {
          const runId = String(numberId(observation.run));
          const latest = record(
            JSON.parse(identity.gh(['api', 'repos/{owner}/{repo}/actions/runs/' + runId])),
          );
          if (
            latest.head_sha !== job.head ||
            latest.run_attempt !== observation.runAttempt ||
            latest.status !== 'completed' ||
            latest.event !== 'pull_request'
          )
            throw Error('CI changed');
          identity.gh(['run', 'rerun', runId]);
          return { action: 'rerun', runId };
        }
      }
      if (job.kind === 'sync') {
        process.env.COSPACE_TASK = job.id;
        process.env.COSPACE_ATTEMPT = String(job.attempt);
        process.env.COSPACE_WORKER = identity.actor();
        const result = record(
          JSON.parse(
            run(process.execPath, [
              'scripts/agent/batch.mts',
              'sync',
              String(job.issue),
              String(job.pr),
              job.head,
            ]),
          ),
        );
        if (result.action !== 'synced') await send(identity, job, 'release');
        return result;
      }
      if (job.kind === 'develop' && record(tree).pr !== null) throw Error('PR already exists');
      if (job.kind === 'develop') {
        const labels = identity
          .gh(['issue', 'view', String(job.issue), '--json', 'labels', '--jq', '.labels[].name'])
          .split('\n');
        if (!labels.includes('agent:in-progress'))
          run(process.execPath, [
            'scripts/agent/batch.mts',
            'claim',
            String(job.issue),
            job.id,
            String(job.attempt),
          ]);
      }
      if (attempt === '--') {
        const supervised = await supervise(identity, job, args.slice(3));
        process.exitCode = supervised.code;
        return supervised;
      }
      return { job, tree };
    } catch (error) {
      if (
        state(identity).tasks.some(
          (t) => t.id === job.id && t.owner === job.owner && t.attempt === job.attempt && !t.result,
        )
      )
        await send(identity, job, 'release');
      throw error;
    }
  }
  if (action === 'pass' && id && evidence) {
    const job = confirmed(data, id, numberId(Number(attempt)));
    if (job.kind !== 'audit') throw Error('Expected audit task');
    const current = await send(identity, job, 'heartbeat');
    if (!current) throw Error('Retired audit');
    process.env.COSPACE_TASK = job.id;
    process.env.COSPACE_ATTEMPT = String(job.attempt);
    process.env.COSPACE_WORKER = identity.actor();
    const target = [String(numberId(job.issue)), String(job.pr), job.head];
    const labels = identity
      .gh(['pr', 'view', String(job.pr), '--json', 'labels', '--jq', '.labels[].name'])
      .split('\n');
    if (!labels.includes('agent:review'))
      run(process.execPath, ['scripts/agent/batch.mts', 'submit', ...target]);
    return {
      action: run(process.execPath, ['scripts/agent/batch.mts', 'pass', ...target, evidence]),
      pr: job.pr,
    };
  }
  if (!['heartbeat', 'release', 'complete', 'defect', 'infrastructure'].includes(action) || !id)
    throw Error('Unknown worker command');
  const job = confirmed(data, id, numberId(Number(attempt)));
  if (!['heartbeat', 'release'].includes(action) && !evidence)
    throw Error('Expected GitHub evidence');
  return (await send(identity, job, action, evidence)) ?? { retired: true };
}
if (import.meta.main) {
  const result = await main(process.argv.slice(2));
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
}
