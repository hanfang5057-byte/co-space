import { record, numberId } from './github.mts';
import type { Ledger } from './delivery-store.mts';

export const maintainer = { login: 'hanfang5057-byte', id: 230938498 };

/** Only the original maintainer dispatch can initiate adoption. Reruns need a fresh dispatch. */
export function preflight(data: Ledger, env: NodeJS.ProcessEnv) {
  if (env.GITHUB_ACTIONS !== 'true') throw Error('Expected GitHub Actions');
  if (env.DELIVERY_ACTION !== 'adopt') {
    if (data.adopted && data.adoption?.actor === maintainer.id) return 'write';
    if (env.DELIVERY_ACTION && env.DELIVERY_ACTION !== 'reconcile')
      throw Error('Adoption required');
    return 'wait';
  }
  if (
    env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    env.GITHUB_REF !== 'refs/heads/dev' ||
    env.GITHUB_ACTOR_ID !== String(maintainer.id) ||
    env.GITHUB_ACTOR !== maintainer.login ||
    env.GITHUB_TRIGGERING_ACTOR !== maintainer.login ||
    env.GITHUB_RUN_ATTEMPT !== '1'
  )
    throw Error('Maintainer dispatch required');
  if (!data.adopted && data.tasks.some((t) => !t.result && t.until > Date.now()))
    throw Error('Active leases prevent adoption');
  return 'adopt';
}

/** Check the decision of the protected job on this run before accessing writer credentials. */
export function requireDecision(
  env: NodeJS.ProcessEnv,
  list: (path: string) => Record<string, unknown>[],
) {
  const run = numberId(Number(env.GITHUB_RUN_ID));
  const approvals = list('actions/runs/' + run + '/approvals').filter((row) => {
    if (!Array.isArray(row.environments)) throw Error('Invalid approval evidence');
    return row.environments.some((entry: unknown) => record(entry).name === 'agent-human-approval');
  });
  const decision = approvals[0];
  if (
    approvals.length !== 1 ||
    decision?.state !== 'approved' ||
    record(decision.user).id !== maintainer.id ||
    record(decision.user).login !== maintainer.login
  )
    throw Error('Missing maintainer environment decision');
  return { run, actor: maintainer.id };
}
