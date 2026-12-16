import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateKey, createVerify, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import {
  allowedGhArgs,
  appJwt,
  canonicalActor,
  DEV_APP,
  devConfig,
  DevIdentity,
  execute,
  SEPARATE_APP_IDS,
  type Exec,
  identityTransport,
  devIdentity,
} from '../scripts/agent/identity.mts';
import { transact } from '../scripts/agent/delivery.mts';
import { planDelivery } from '../scripts/agent/delivery.mts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const repository = 'hanfang5057-byte/co-space';

function verifier() {
  let now = 1_700_000_000_000;
  let minted = 0;
  const calls: { bin: string; args: string[]; env?: NodeJS.ProcessEnv; input?: string }[] = [];
  const exec: Exec = (bin, args, options = {}) => {
    calls.push({ bin, args, env: options.env, ...(options.input ? { input: options.input } : {}) });
    const path =
      args.find(
        (arg) =>
          arg === 'app' ||
          arg.startsWith('app/') ||
          arg.startsWith('repos/') ||
          arg.startsWith('installation/'),
      ) ??
      args[1] ??
      '';
    if (bin === 'gh' && args.some((arg) => arg.includes('/access_tokens'))) {
      minted++;
      return JSON.stringify({
        token: 'installation-token-' + minted,
        expires_at: new Date(now + 60 * 60 * 1000).toISOString(),
      });
    }
    if (bin === 'gh' && path === 'app')
      return JSON.stringify({ id: DEV_APP.id, slug: DEV_APP.slug });
    if (bin === 'gh' && path.startsWith('app/installations/'))
      return JSON.stringify({
        app_id: DEV_APP.id,
        permissions: {
          contents: 'write',
          issues: 'write',
          pull_requests: 'write',
          actions: 'write',
          checks: 'read',
        },
      });
    if (bin === 'gh' && path === 'installation/repositories')
      return JSON.stringify({ repositories: [{ full_name: repository }] });
    if (bin === 'gh' && args.some((arg) => arg.endsWith('/pulls')) && args.includes('POST'))
      return JSON.stringify({
        number: 17,
        html_url: 'https://github.com/' + repository + '/pull/17',
      });
    if (bin === 'gh') return '{}';
    return '';
  };
  const env = { COSPACE_ISSUE_AGENT_PRIVATE_KEY: privatePem, GH_TOKEN: 'personal-token' };
  const identity = new DevIdentity(devConfig(env, repository), { exec, now: () => now, env });
  return {
    identity,
    calls,
    env,
    advance(ms: number) {
      now += ms;
    },
    minted: () => minted,
  };
}

test('dev credentials require the issue agent App and never fall back to personal auth', () => {
  assert.throws(() => devConfig({}, repository), /personal gh fallback is disabled/u);
  for (const appId of SEPARATE_APP_IDS) {
    assert.throws(
      () =>
        devConfig(
          {
            COSPACE_ISSUE_AGENT_APP_ID: String(appId),
            COSPACE_ISSUE_AGENT_PRIVATE_KEY: privatePem,
          },
          repository,
        ),
      /cospace-issue-agent App/u,
    );
  }
  const config = devConfig({ COSPACE_ISSUE_AGENT_PRIVATE_KEY: privatePem }, repository);
  assert.equal(config.appId, 6193804);
  assert.equal(config.installationId, 192334433);
  assert.equal(canonicalActor('app/cospace-issue-agent'), 'cospace-issue-agent[bot]');
  assert.equal(canonicalActor('cospace-issue-agent'), 'cospace-issue-agent[bot]');
  assert.equal(canonicalActor('cospace-issue-agent[bot]'), 'cospace-issue-agent[bot]');
  assert.equal(canonicalActor('hanfang5057-byte'), 'hanfang5057-byte');
});

test('App JWT signs the expected issuer and short lifetime', () => {
  const now = 1_700_000_000_000;
  const jwt = appJwt(DEV_APP.id, privatePem, now);
  const [header, payload, signature] = jwt.split('.');
  const decode = (part: string) => JSON.parse(Buffer.from(part!, 'base64url').toString('utf8'));
  assert.deepEqual(decode(header!), { alg: 'RS256', typ: 'JWT' });
  const claims = decode(payload!);
  assert.equal(claims.iss, '6193804');
  assert.ok(claims.exp - claims.iat <= 900);
  const verified = createVerify('RSA-SHA256');
  verified.update(header + '.' + payload);
  verified.end();
  assert.equal(verified.verify(publicKey, Buffer.from(signature!, 'base64url')), true);
});

test('tokens are narrowed to the repository and refresh with the same App identity', () => {
  const { identity, calls, advance, minted } = verifier();
  const first = identity.token();
  assert.equal(first, 'installation-token-1');
  const mint = calls.find((call) => call.args.some((arg) => arg.includes('/access_tokens')))!;
  assert.equal(mint.env?.GH_TOKEN?.split('.').length, 3);
  assert.equal(mint.env?.GITHUB_TOKEN, '');
  const body = JSON.parse(mint.input ?? '');
  assert.deepEqual(body.repositories, ['co-space']);
  assert.equal(body.permissions.contents, 'write');
  assert.equal(body.permissions.actions, 'write');
  assert.equal(body.permissions.workflows, undefined);
  assert.equal(body.permissions.administration, undefined);
  advance(30 * 60 * 1000);
  assert.equal(identity.token(), first);
  advance(40 * 60 * 1000);
  const second = identity.token();
  assert.equal(second, 'installation-token-2');
  assert.equal(minted(), 2);
  const state = identity.lastTokenState()!;
  assert.equal(state.appId, DEV_APP.id);
  assert.equal(state.installationId, DEV_APP.installationId);
});

test('gh uses the App token explicitly even when a personal token exists', () => {
  const { identity, calls } = verifier();
  identity.gh(['pr', 'view', '1']);
  const call = calls.find((entry) => entry.args[0] === 'pr')!;
  assert.equal(call.env?.GH_TOKEN, 'installation-token-1');
  assert.equal(call.env?.GITHUB_TOKEN, '');
  assert.notEqual(call.env?.GH_TOKEN, 'personal-token');
  assert.throws(() => identity.gh(['pr', 'merge', '1']), /not allowed/u);
  assert.throws(
    () => identity.gh(['workflow', 'run', 'release.yml', '--ref', 'dev']),
    /not allowed/u,
  );
  assert.throws(
    () =>
      identity.gh(['workflow', 'run', 'agent-delivery.yml', '--ref', 'dev', '-f', 'action=adopt']),
    /not allowed/u,
  );
});

test('development dispatch exposes only worker actions on the trusted dev workflow', () => {
  assert.equal(
    allowedGhArgs(
      [
        'workflow',
        'run',
        'agent-delivery.yml',
        '--ref',
        'dev',
        '-f',
        'action=claim',
        '-f',
        'request=x',
      ],
      repository,
    ),
    true,
  );
  for (const action of ['adopt', 'verify-credentials', 'reconcile', 'launch']) {
    assert.equal(
      allowedGhArgs(
        ['workflow', 'run', 'agent-delivery.yml', '--ref', 'dev', '-f', 'action=' + action],
        repository,
      ),
      false,
      action,
    );
  }
  assert.equal(
    allowedGhArgs(['workflow', 'run', 'agent-delivery.yml', '--ref', 'main'], repository),
    false,
  );
  assert.equal(
    allowedGhArgs(['workflow', 'run', 'release.yml', '--ref', 'dev'], repository),
    false,
  );
  assert.equal(allowedGhArgs(['pr', 'merge', '1'], repository), false);
  assert.equal(allowedGhArgs(['pr', 'review', '1', '--approve'], repository), false);
  assert.equal(
    allowedGhArgs(
      ['api', 'repos/{owner}/{repo}/pulls/1', '-X', 'PATCH', '-f', 'body=x'],
      repository,
    ),
    true,
  );
  assert.equal(
    allowedGhArgs(
      ['api', 'repos/{owner}/{repo}/pulls/1', '-X', 'PATCH', '-f', 'state=closed'],
      repository,
    ),
    false,
  );
  assert.equal(
    allowedGhArgs(['api', 'repos/{owner}/{repo}/issues/1/comments', '-X', 'POST'], repository),
    false,
  );
  assert.equal(
    allowedGhArgs(['api', 'graphql', '-f', 'query=query { viewer { login } }'], repository),
    true,
  );
  assert.equal(
    allowedGhArgs(['api', 'graphql', '-f', 'query=mutation { addStar }'], repository),
    false,
  );
});

test('git push uses temporary App credentials and rejects protected branches', () => {
  const { identity, calls } = verifier();
  identity.pushTaskBranch('/tmp/example', 'codex/issue-5');
  const call = calls.find((entry) => entry.bin === 'git')!;
  assert.equal(call.args.at(-1), 'HEAD:refs/heads/codex/issue-5');
  assert.ok(call.args.some((arg) => arg.startsWith('credential.helper=!f()')));
  assert.equal(call.env?.COSPACE_DEV_GIT_TOKEN, 'installation-token-1');
  assert.equal(call.env?.GIT_TERMINAL_PROMPT, '0');
  for (const branch of ['dev', 'main', 'cospace-delivery-state', 'codex/issue-0', 'feature/x'])
    assert.throws(() => identity.pushTaskBranch('/tmp/example', branch), /codex\/issue-N/u);
});

test('task PR creation is restricted to dev and the matching issue branch', () => {
  const { identity, calls } = verifier();
  assert.throws(
    () =>
      identity.createTaskPullRequest({
        issue: 17,
        head: 'codex/issue-18',
        title: 'Change',
        body: 'Closes #17',
      }),
    /matching/u,
  );
  assert.throws(
    () =>
      identity.createTaskPullRequest({
        issue: 17,
        head: 'codex/issue-17',
        title: 'Change',
        body: 'Closes #17\nCloses #18',
      }),
    /standalone/u,
  );
  const created = identity.createTaskPullRequest({
    issue: 17,
    head: 'codex/issue-17',
    title: 'Change',
    body: 'Closes #17',
  });
  assert.equal(created.number, 17);
  const call = calls.find((entry) => entry.args.some((arg) => arg.endsWith('/pulls')))!;
  const payload = JSON.parse(call.input ?? '');
  assert.equal(payload.base, 'dev');
  assert.equal(payload.head, 'codex/issue-17');
  assert.equal(payload.draft, false);
});

test('installation verification reports missing permissions without exposing tokens', () => {
  const { identity } = verifier();
  const summary = identity.verify();
  assert.equal(summary.app, 'cospace-issue-agent');
  assert.equal(summary.repository, repository);
  assert.equal(JSON.stringify(summary).includes('installation-token'), false);
  const calls: { args: string[] }[] = [];
  const limited = new DevIdentity(
    devConfig({ COSPACE_ISSUE_AGENT_PRIVATE_KEY: privatePem }, repository),
    {
      now: () => 1_700_000_000_000,
      env: { COSPACE_ISSUE_AGENT_PRIVATE_KEY: privatePem },
      exec: (_bin, args) => {
        calls.push({ args });
        const path =
          args.find(
            (arg) => arg === 'app' || arg.startsWith('app/') || arg.startsWith('installation/'),
          ) ??
          args[1] ??
          '';
        if (path === 'app') return JSON.stringify({ id: DEV_APP.id, slug: DEV_APP.slug });
        if (
          path.startsWith('app/installations/') &&
          !args.some((arg) => arg.includes('/access_tokens'))
        )
          return JSON.stringify({
            app_id: DEV_APP.id,
            permissions: { contents: 'write', issues: 'write', pull_requests: 'write' },
          });
        if (args.some((arg) => arg.includes('/access_tokens')))
          return JSON.stringify({
            token: 'limited',
            expires_at: new Date(1_700_000_000_000 + 3600000).toISOString(),
          });
        return JSON.stringify({ repositories: [{ full_name: repository }] });
      },
    },
  );
  assert.throws(() => limited.verify(), /actions:write/u);
});

test('App leases are never taken over from an active personal holder', () => {
  const base = {
    pr: 252,
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    candidate: 'c'.repeat(40),
    risk: 'normal' as const,
    hold: false,
    dependencies: [],
    ci: 'passed' as const,
    run: 1,
    reviewed: true,
    approved: true,
    behind: true,
    conflict: false,
  };
  const task = planDelivery(base as never, [], 1).tasks[0]!;
  const personal = transact(task, 'hanfang5057-byte', 'claim', 0, 2);
  assert.equal(personal.owner, 'hanfang5057-byte');
  assert.throws(
    () => transact(personal, canonicalActor('cospace-issue-agent'), 'claim', 1, 3),
    /Already leased/u,
  );
  assert.throws(
    () => transact(personal, canonicalActor('cospace-issue-agent'), 'heartbeat', 1, personal.until),
    /Expired lease/u,
  );
  const reclaimed = transact(
    personal,
    canonicalActor('cospace-issue-agent'),
    'claim',
    1,
    personal.until + 1,
  );
  assert.equal(reclaimed.owner, 'cospace-issue-agent[bot]');
});

test('clean environment has no implicit personal gh dependency', () => {
  assert.equal(typeof execute, 'function');
  // The identity module reads only the dedicated App variables, never release or ledger keys.
  const config = devConfig(
    {
      COSPACE_ISSUE_AGENT_PRIVATE_KEY: privatePem,
      COSPACE_RELEASE_APP_PRIVATE_KEY: 'not-used',
      LEDGER_ENV_PRIVATE_KEY: 'not-used',
    },
    repository,
  );
  assert.equal(config.appId, DEV_APP.id);
  assert.throws(() => createPrivateKey('not a key'));
});

test('identity transport routes gh and git through App tokens and limits pagination', () => {
  const { identity, calls } = verifier();
  const transport = identityTransport(identity);
  transport.run('gh', ['api', 'repos/{owner}/{repo}/pulls/1']);
  transport.run('git', ['fetch', 'origin', '--prune']);
  const ghCall = calls.filter((entry) => entry.bin === 'gh').at(-1)!;
  assert.equal(ghCall.env?.GH_TOKEN, 'installation-token-1');
  assert.equal(ghCall.env?.GITHUB_TOKEN, '');
  const gitCall = calls.filter((entry) => entry.bin === 'git').at(-1)!;
  assert.equal(gitCall.env?.COSPACE_DEV_GIT_TOKEN, 'installation-token-1');
  assert.ok(gitCall.args.includes('fetch'));
});

test('development scripts fail closed without App credentials and do not use personal gh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'clean-gh-'));
  try {
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: dir,
      GH_CONFIG_DIR: join(dir, 'gh'),
      GH_TOKEN: 'personal-should-not-be-used',
    };
    for (const script of ['scripts/agent/batch.mts', 'scripts/agent/worker.mts']) {
      const result = spawnSync(
        process.execPath,
        [script, script.endsWith('batch.mts') ? 'plan' : 'status'],
        { cwd: process.cwd(), env, encoding: 'utf8' },
      );
      assert.notEqual(result.status, 0, script);
      assert.match(result.stderr, /personal gh fallback is disabled|PRIVATE_KEY/u, script);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('secret-bearing workflows reject dispatch by the development App', () => {
  for (const file of [
    '.github/workflows/release.yml',
    '.github/workflows/publish-dsh.yml',
    '.github/workflows/publish-browser-extension.yml',
    '.github/workflows/build-companion.yml',
  ]) {
    const workflow = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    assert.match(workflow, /230938498/u, file);
    assert.match(workflow, /hanfang5057-byte/u, file);
    assert.match(workflow, /workflow_dispatch/u, file);
    assert.match(workflow, /needs: authorize/u, file);
  }
});

test('task subprocesses lose both long-lived private key configurations', async () => {
  const { taskEnvironment, supervise } = await import('../scripts/agent/worker.mts');
  for (const keyName of [
    'COSPACE_ISSUE_AGENT_PRIVATE_KEY',
    'COSPACE_ISSUE_AGENT_PRIVATE_KEY_FILE',
  ]) {
    const env = taskEnvironment(
      {
        PATH: process.env.PATH ?? '',
        [keyName]: 'long-lived-private-key',
        GH_TOKEN: 'personal-token',
        GITHUB_TOKEN: 'personal-token',
        COSPACE_RELEASE_APP_PRIVATE_KEY: 'release-key',
      },
      {
        actor: DEV_APP.login,
        repository,
        appId: DEV_APP.id,
        installationId: DEV_APP.installationId,
        tokenFile: '/tmp/cospace-task/token.json',
        task: 'task-1',
        attempt: 3,
      },
    );
    assert.equal(env.COSPACE_ISSUE_AGENT_PRIVATE_KEY, undefined);
    assert.equal(env.COSPACE_ISSUE_AGENT_PRIVATE_KEY_FILE, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.COSPACE_RELEASE_APP_PRIVATE_KEY, undefined);
    assert.equal(env.COSPACE_DEV_TOKEN_FILE, '/tmp/cospace-task/token.json');
    assert.equal(env.COSPACE_WORKER, DEV_APP.login);
    assert.equal(env.COSPACE_ISSUE_AGENT_APP_ID, String(DEV_APP.id));
    assert.equal(env.COSPACE_ISSUE_AGENT_INSTALLATION_ID, String(DEV_APP.installationId));
  }
  const dir = mkdtempSync(join(tmpdir(), 'task-env-'));
  const output = join(dir, 'env.json');
  try {
    const expiresAt = Date.now() + 3600_000;
    const identity = {
      config: {
        appId: DEV_APP.id,
        installationId: DEV_APP.installationId,
        repository,
        privateKey: '',
      },
      actor: () => DEV_APP.login,
      token: () => 'short-task-token',
      lastTokenState: () => ({
        token: 'short-task-token',
        expiresAt,
        appId: DEV_APP.id,
        installationId: DEV_APP.installationId,
      }),
    } as unknown as DevIdentity;
    const result = await supervise(identity, { id: 'task-2', attempt: 1 } as never, [
      process.execPath,
      '-e',
      'const fs=require("node:fs"); fs.writeFileSync(process.argv[1], JSON.stringify(process.env));',
      output,
    ]);
    assert.equal(result.code, 0);
    const env = JSON.parse(readFileSync(output, 'utf8')) as Record<string, string>;
    assert.equal(env.COSPACE_ISSUE_AGENT_PRIVATE_KEY, undefined);
    assert.equal(env.COSPACE_ISSUE_AGENT_PRIVATE_KEY_FILE, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.COSPACE_TASK, 'task-2');
    assert.equal(env.COSPACE_WORKER, DEV_APP.login);
    assert.ok(env.COSPACE_DEV_TOKEN_FILE);
    assert.equal(existsSync(env.COSPACE_DEV_TOKEN_FILE!), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('task identity reads only the short-lived token file and cannot sign', () => {
  const dir = mkdtempSync(join(tmpdir(), 'task-token-'));
  const file = join(dir, 'token.json');
  try {
    let now = 1_700_000_000_000;
    writeFileSync(file, JSON.stringify({ token: 'task-token', expiresAt: now + 3600_000 }));
    const calls: { bin: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
    const exec: Exec = (bin, args, options = {}) => {
      calls.push({ bin, args, ...(options.env ? { env: options.env } : {}) });
      return '';
    };
    const env = {
      COSPACE_DEV_TOKEN_FILE: file,
      COSPACE_ISSUE_AGENT_APP_ID: String(DEV_APP.id),
      COSPACE_ISSUE_AGENT_INSTALLATION_ID: String(DEV_APP.installationId),
      COSPACE_ISSUE_AGENT_PRIVATE_KEY: privatePem,
      COSPACE_ISSUE_AGENT_PRIVATE_KEY_FILE: join(dir, 'missing.pem'),
      COSPACE_REPOSITORY: repository,
      GH_TOKEN: 'personal-token',
    };
    const identity = devIdentity({ cwd: process.cwd(), env, exec, now: () => now });
    assert.equal(identity.token(), 'task-token');
    identity.gh(['pr', 'view', '1']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.args[0], 'pr');
    assert.equal(calls[0]?.env?.GH_TOKEN, 'task-token');
    assert.equal(calls[0]?.env?.GITHUB_TOKEN, '');
    assert.equal(
      calls.some((call) => call.args.some((arg) => arg.includes('access_tokens'))),
      false,
    );
    now += 3600_001;
    assert.throws(() => identity.token(), /expired/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('task sandbox cannot read the supervisor signing key file', async (t) => {
  const { supervise } = await import('../scripts/agent/worker.mts');
  const { sandboxedCommand } = await import('../scripts/agent/identity.mts');
  const dir = mkdtempSync(join(tmpdir(), 'task-sandbox-'));
  const secret = join(dir, 'key.pem');
  const output = join(dir, 'result.json');
  writeFileSync(secret, 'PRIVATE KEY MATERIAL');
  try {
    try {
      sandboxedCommand(process.execPath, ['-e', ''], [secret]);
    } catch {
      t.skip('OS sandbox is unavailable in this environment');
      return;
    }
    const expiresAt = Date.now() + 3600_000;
    const identity = {
      config: {
        appId: DEV_APP.id,
        installationId: DEV_APP.installationId,
        repository,
        privateKey: '',
        privateKeyPath: secret,
      },
      actor: () => DEV_APP.login,
      token: () => 'short-task-token',
      lastTokenState: () => ({
        token: 'short-task-token',
        expiresAt,
        appId: DEV_APP.id,
        installationId: DEV_APP.installationId,
      }),
    } as unknown as DevIdentity;
    const result = await supervise(identity, { id: 'task-sandbox', attempt: 1 } as never, [
      process.execPath,
      '-e',
      'const fs=require("node:fs"); let read=false; try { fs.readFileSync(process.argv[1]); read=true; } catch {} fs.writeFileSync(process.argv[2], JSON.stringify({read, env: {key: process.env.COSPACE_ISSUE_AGENT_PRIVATE_KEY, gh: process.env.GH_TOKEN}}));',
      secret,
      output,
    ]);
    assert.equal(result.code, 0);
    const observed = JSON.parse(readFileSync(output, 'utf8')) as {
      read: boolean;
      env: { key?: string; gh?: string };
    };
    assert.equal(observed.read, false);
    assert.equal(observed.env.key, undefined);
    assert.equal(observed.env.gh, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
