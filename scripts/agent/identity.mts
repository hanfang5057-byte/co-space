import { createPrivateKey, createSign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { numberId, record, string } from './github.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';

/** The development identity already installed for issue work. */
export const DEV_APP = {
  id: 6193804,
  installationId: 192334433,
  slug: 'cospace-issue-agent',
  login: 'cospace-issue-agent[bot]',
} as const;
export const DEV_REPOSITORY = 'hanfang5057-byte/co-space';

/** These identities own release, takeover and state-write permissions, never development. */
export const SEPARATE_APP_IDS = new Set([5961144, 6233480]);
export const DEV_PERMISSIONS = {
  actions: 'write',
  checks: 'read',
  contents: 'write',
  issues: 'write',
  pull_requests: 'write',
} as const;
export const WORKER_DISPATCH_ACTIONS = [
  'claim',
  'heartbeat',
  'release',
  'complete',
  'defect',
  'infrastructure',
] as const;

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
}
export type Exec = (binary: string, args: string[], options?: ExecOptions) => string;

export const execute: Exec = (binary, args, options = {}) =>
  execFileSync(binary, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();

export interface DevIdentityConfig {
  appId: number;
  installationId: number;
  privateKey: string;
  privateKeyPath?: string;
  repository: string;
}

export function canonicalActor(login: string) {
  if (/^(?:app\/)?cospace-issue-agent(?:\[bot\])?$/iu.test(login)) return DEV_APP.login;
  if (/^(?:app\/)?cospace-reviewer-agent(?:\[bot\])?$/iu.test(login))
    return 'cospace-reviewer-agent[bot]';
  return login;
}

export function repositoryFromGit(cwd: string, exec: Exec = execute) {
  let url = '';
  try {
    url = exec('git', ['remote', 'get-url', 'origin'], { cwd }).trim();
  } catch {
    url = '';
  }
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/u.exec(
      url,
    );
  if (!match?.[1]) throw new Error('Expected a GitHub origin remote');
  return match[1];
}

function devIdentityBase(env: NodeJS.ProcessEnv, repository: string) {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repository)) throw new Error('Invalid repository');
  const appRaw = env.COSPACE_ISSUE_AGENT_APP_ID ?? String(DEV_APP.id);
  const appId = numberId(Number(appRaw));
  if (appId !== DEV_APP.id || SEPARATE_APP_IDS.has(appId))
    throw new Error(
      'Development must use the cospace-issue-agent App, not a release or writer App',
    );
  const installationRaw =
    env.COSPACE_ISSUE_AGENT_INSTALLATION_ID ??
    (repository === DEV_REPOSITORY ? String(DEV_APP.installationId) : '');
  const installationId = numberId(Number(installationRaw));
  return { appId, installationId, repository };
}

export function devConfig(
  env: NodeJS.ProcessEnv = process.env,
  repository = env.COSPACE_REPOSITORY || DEV_REPOSITORY,
): DevIdentityConfig {
  const base = devIdentityBase(env, repository);
  let keyPath: string | undefined;
  const key = (
    env.COSPACE_ISSUE_AGENT_PRIVATE_KEY ??
    (env.COSPACE_ISSUE_AGENT_PRIVATE_KEY_FILE
      ? (() => {
          keyPath = realpathSync(env.COSPACE_ISSUE_AGENT_PRIVATE_KEY_FILE);
          return readFileSync(keyPath, 'utf8');
        })()
      : '')
  ).trim();
  if (!key)
    throw new Error(
      'COSPACE_ISSUE_AGENT_PRIVATE_KEY or COSPACE_ISSUE_AGENT_PRIVATE_KEY_FILE is required; personal gh fallback is disabled',
    );
  try {
    createPrivateKey(key);
  } catch {
    throw new Error('Invalid cospace-issue-agent private key');
  }
  return { ...base, privateKey: key, ...(keyPath ? { privateKeyPath: keyPath } : {}) };
}

function base64url(value: string | Buffer) {
  return Buffer.from(value).toString('base64url');
}

export function appJwt(appId: number, privateKey: string, nowMs: number) {
  const now = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const data = header + '.' + payload;
  const signer = createSign('RSA-SHA256');
  signer.update(data);
  signer.end();
  const signature = signer.sign(privateKey).toString('base64url');
  return data + '.' + signature;
}

export interface TokenState {
  token: string;
  expiresAt: number;
  appId: number;
  installationId: number;
}

function secretFreeEnv(env: NodeJS.ProcessEnv, token: string) {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of [
    'GH_ENTERPRISE_TOKEN',
    'GITHUB_ENTERPRISE_TOKEN',
    'GIT_ASKPASS',
    'SSH_ASKPASS',
  ])
    delete next[key];
  next.GH_TOKEN = token;
  next.GITHUB_TOKEN = '';
  next.GH_HOST = 'github.com';
  next.GH_PROMPT_DISABLED = '1';
  next.GIT_TERMINAL_PROMPT = '0';
  return next;
}

export class DevIdentity {
  readonly config: DevIdentityConfig;
  private readonly exec: Exec;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly tokenFile?: string;
  private cached?: TokenState;

  constructor(
    config: DevIdentityConfig,
    options: {
      exec?: Exec;
      now?: () => number;
      env?: NodeJS.ProcessEnv;
      tokenFile?: string;
    } = {},
  ) {
    this.config = config;
    this.exec = options.exec ?? execute;
    this.now = options.now ?? Date.now;
    this.env = options.env ?? process.env;
    this.tokenFile = options.tokenFile;
  }

  actor() {
    return DEV_APP.login;
  }

  private jwt() {
    return appJwt(this.config.appId, this.config.privateKey, this.now());
  }

  /** Mint with the App key, narrowing the installation token to this repository and permissions. */
  private mint() {
    if (!this.config.privateKey)
      throw new Error(
        'Signing key is held by the supervisor; task processes only receive a token file',
      );
    const jwt = this.jwt();
    const env = secretFreeEnv(this.env, jwt);
    const raw = this.exec(
      'gh',
      [
        'api',
        '--method',
        'POST',
        `app/installations/${this.config.installationId}/access_tokens`,
        '--input',
        '-',
      ],
      {
        env,
        input: JSON.stringify({
          repositories: [this.config.repository.split('/')[1]],
          permissions: { ...DEV_PERMISSIONS },
        }),
      },
    );
    const data = record(JSON.parse(raw));
    const token = string(data.token);
    const expiresAt = Date.parse(string(data.expires_at));
    if (!token || !Number.isFinite(expiresAt) || expiresAt <= this.now())
      throw new Error('Invalid installation token response');
    this.cached = {
      token,
      expiresAt,
      appId: this.config.appId,
      installationId: this.config.installationId,
    };
    return this.cached;
  }

  /** Return a live token, refreshing with the same App identity before it expires. */
  token() {
    if (this.tokenFile) {
      let data: Record<string, unknown>;
      try {
        data = record(JSON.parse(readFileSync(this.tokenFile, 'utf8')));
      } catch {
        throw new Error('Task credential file is unreadable; ask the supervisor to refresh it');
      }
      const token = string(data.token);
      const expiresAt =
        typeof data.expiresAt === 'number' ? data.expiresAt : Date.parse(string(data.expiresAt));
      if (!token || !Number.isFinite(expiresAt) || expiresAt <= this.now())
        throw new Error('Task credential expired; ask the supervisor to refresh it');
      this.cached = {
        token,
        expiresAt,
        appId: this.config.appId,
        installationId: this.config.installationId,
      };
      return token;
    }
    const margin = 5 * 60 * 1000;
    if (this.cached && this.cached.expiresAt - margin > this.now()) return this.cached.token;
    return this.mint().token;
  }

  lastTokenState(): TokenState | undefined {
    return this.cached;
  }

  gh(args: string[], options: { cwd?: string; input?: string; raw?: boolean } = {}) {
    if (!args.length) throw new Error('Expected gh arguments');
    if (!options.raw && !allowedGhArgs(args, this.config.repository))
      throw new Error('Development identity is not allowed to run this gh command');
    const token = this.token();
    return this.exec('gh', args, {
      cwd: options.cwd,
      input: options.input,
      env: secretFreeEnv(this.env, token),
    });
  }

  private ghWithJwt(args: string[]) {
    return this.exec('gh', args, { env: secretFreeEnv(this.env, this.jwt()) });
  }

  private ghWithToken(args: string[]) {
    return this.exec('gh', args, { env: secretFreeEnv(this.env, this.token()) });
  }

  /** git over HTTPS with short-lived App credentials; never reads personal git helpers. */
  git(args: string[], options: { cwd?: string } = {}) {
    const token = this.token();
    const helper =
      '!f() { echo username=x-access-token; echo "password=$COSPACE_DEV_GIT_TOKEN"; }; f';
    const gitArgs = [
      '-c',
      'credential.helper=',
      '-c',
      'credential.helper=' + helper,
      '-c',
      'url.https://github.com/.insteadOf=git@github.com:',
      '-c',
      'url.https://github.com/.insteadOf=ssh://git@github.com/',
      ...args,
    ];
    return this.exec('git', gitArgs, {
      cwd: options.cwd,
      env: { ...secretFreeEnv(this.env, token), COSPACE_DEV_GIT_TOKEN: token },
    });
  }

  fetch(cwd: string) {
    return this.git(['fetch', 'origin', '--prune'], { cwd });
  }

  pushTaskBranch(cwd: string, branch: string) {
    if (!/^codex\/issue-[1-9]\d*$/u.test(branch))
      throw new Error('Development pushes are limited to authorized codex/issue-N branches');
    return this.git(['push', 'origin', `HEAD:refs/heads/${branch}`], { cwd });
  }

  /** Verify the installed App scope and permissions without printing credentials. */
  verify() {
    const app = record(JSON.parse(this.ghWithJwt(['api', 'app'])));
    if (numberId(app.id) !== DEV_APP.id || app.slug !== DEV_APP.slug)
      throw new Error('Authenticated App is not cospace-issue-agent');
    const installation = record(
      JSON.parse(this.ghWithJwt(['api', `app/installations/${this.config.installationId}`])),
    );
    if (numberId(installation.app_id) !== this.config.appId)
      throw new Error('Installation does not belong to cospace-issue-agent');
    const permissions = record(installation.permissions);
    const missing: string[] = [];
    for (const [name, needed] of Object.entries(DEV_PERMISSIONS)) {
      const granted = string(permissions[name] ?? 'none');
      const rank = (level: string) => (level === 'write' ? 2 : level === 'read' ? 1 : 0);
      if (rank(granted) < rank(needed)) missing.push(`${name}:${needed}`);
    }
    if (missing.length)
      throw new Error('cospace-issue-agent is missing required permissions: ' + missing.join(', '));
    this.token();
    const repositories = record(JSON.parse(this.ghWithToken(['api', 'installation/repositories'])));
    if (!Array.isArray(repositories.repositories))
      throw new Error('Invalid installation repository response');
    const names = repositories.repositories.map((row) => string(record(row).full_name));
    if (!names.includes(this.config.repository))
      throw new Error('cospace-issue-agent is not installed on ' + this.config.repository);
    return {
      app: DEV_APP.slug,
      actor: DEV_APP.login,
      appId: this.config.appId,
      installationId: this.config.installationId,
      repository: this.config.repository,
      permissions: { ...DEV_PERMISSIONS },
      repositories: names,
    };
  }

  createTaskPullRequest(input: {
    issue: number;
    head: string;
    title: string;
    body: string;
    cwd?: string;
  }) {
    const issue = numberId(input.issue);
    const branch = `codex/issue-${issue}`;
    if (input.head !== branch)
      throw new Error('Task pull requests require the matching codex/issue-N branch');
    if (!input.title.trim() || input.title.includes('\n'))
      throw new Error('Invalid pull request title');
    if (!input.body.split(/\r?\n/u).includes(`Closes #${issue}`))
      throw new Error(`Pull request body needs a standalone Closes #${issue}`);
    const closing = parseClosingIssueNumbers(input.body);
    if (closing.length !== 1 || closing[0] !== issue)
      throw new Error(
        'Pull request body needs exactly one standalone closing reference for its issue',
      );
    const raw = this.gh(
      ['api', '--method', 'POST', `repos/${this.config.repository}/pulls`, '--input', '-'],
      {
        cwd: input.cwd,
        input: JSON.stringify({
          title: input.title,
          body: input.body,
          head: branch,
          base: 'dev',
          draft: false,
        }),
        raw: true,
      },
    );
    const created = record(JSON.parse(raw));
    return { number: numberId(created.number), url: string(created.html_url), head: branch };
  }

  editPullRequestBody(pr: number, body: string, cwd?: string) {
    const number = numberId(pr);
    const raw = this.gh(
      [
        'api',
        '--method',
        'PATCH',
        `repos/${this.config.repository}/pulls/${number}`,
        '--input',
        '-',
      ],
      { cwd, input: JSON.stringify({ body }), raw: true },
    );
    return record(JSON.parse(raw));
  }

  commentPullRequest(pr: number, body: string, cwd?: string) {
    const number = numberId(pr);
    this.gh(
      [
        'api',
        '--method',
        'POST',
        `repos/${this.config.repository}/issues/${number}/comments`,
        '--input',
        '-',
      ],
      { cwd, input: JSON.stringify({ body }), raw: true },
    );
    return true;
  }

  dispatchDelivery(fields: Record<string, string>, cwd?: string) {
    const action = fields.action ?? '';
    if (!(WORKER_DISPATCH_ACTIONS as readonly string[]).includes(action))
      throw new Error('Development identity cannot dispatch this delivery action');
    const args = [
      'workflow',
      'run',
      'agent-delivery.yml',
      '--ref',
      'dev',
      ...Object.entries(fields).flatMap(([key, value]) => ['-f', `${key}=${value}`]),
    ];
    return this.gh(args, { cwd, raw: true });
  }
}

/** Build the production development identity for a checkout. */
function findExecutable(name: string) {
  if (process.env.COSPACE_BWRAP && existsSync(process.env.COSPACE_BWRAP))
    return process.env.COSPACE_BWRAP;
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const candidate = dir + '/' + name;
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Run the task under an OS boundary that cannot read the supervisor's signing key. */
export function sandboxedCommand(
  file: string,
  args: string[],
  secretPaths: string[],
  platform = process.platform,
) {
  const secrets = [
    ...new Set(secretPaths.map((path) => (existsSync(path) ? realpathSync(path) : path))),
  ];
  if (platform === 'darwin') {
    if (!existsSync('/usr/bin/sandbox-exec'))
      throw new Error(
        'macOS sandbox-exec is unavailable; refusing to run a task with signing credentials',
      );
    const rules = secrets
      .map(
        (path) =>
          `(deny file-read* (literal "${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"))`,
      )
      .join(' ');
    const profile = `(version 1) (allow default) (deny process-info*) ${rules}`;
    return { command: '/usr/bin/sandbox-exec', args: ['-p', profile, file, ...args] };
  }
  if (platform === 'linux') {
    const bwrap = findExecutable('bwrap');
    if (!bwrap)
      throw new Error('bubblewrap is unavailable; refusing to run a task with signing credentials');
    return {
      command: bwrap,
      args: [
        '--dev-bind',
        '/',
        '/',
        '--unshare-pid',
        '--proc',
        '/proc',
        ...secrets.flatMap((path) => ['--ro-bind', '/dev/null', path]),
        '--die-with-parent',
        '--',
        file,
        ...args,
      ],
    };
  }
  throw new Error(
    'No OS sandbox is available on ' +
      platform +
      '; refusing to run a task with signing credentials',
  );
}

export function devIdentity(
  options: { cwd?: string; env?: NodeJS.ProcessEnv; exec?: Exec; now?: () => number } = {},
) {
  const env = options.env ?? process.env;
  const repository =
    env.COSPACE_REPOSITORY ?? repositoryFromGit(options.cwd ?? process.cwd(), options.exec);
  const tokenFile = env.COSPACE_DEV_TOKEN_FILE;
  const config = tokenFile
    ? { ...devIdentityBase(env, repository), privateKey: '' }
    : devConfig(env, repository);
  return new DevIdentity(config, {
    ...(options.exec ? { exec: options.exec } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(tokenFile ? { tokenFile } : {}),
    env,
  });
}

function repoPath(path: string, repository: string) {
  return (
    path === `repos/${repository}` ||
    path.startsWith(`repos/${repository}/`) ||
    path === 'repos/{owner}/{repo}' ||
    path.startsWith('repos/{owner}/{repo}/')
  );
}

/** Allowlist the GitHub calls used by the development worker, never administrative or release commands. */
export function allowedGhArgs(args: readonly string[], repository: string): boolean {
  const [group, action, ...rest] = args;
  if (args.some((arg) => arg === '--admin' || arg.startsWith('--force') || arg === '--auto'))
    return false;
  if (group === 'pr') {
    if (action === 'view' || action === 'list') return true;
    if (action === 'edit') {
      const allowed = new Set([
        '--add-label',
        '--remove-label',
        '--title',
        '--body',
        '--body-file',
      ]);
      for (let index = 0; index < rest.length; index++) {
        const value = rest[index] ?? '';
        if (value.startsWith('-')) {
          if (!allowed.has(value)) return false;
          index++;
        }
      }
      return true;
    }
    if (action === 'comment') return rest.includes('--body') || rest.includes('--body-file');
    return false;
  }
  if (group === 'issue') {
    if (action === 'view' || action === 'list') return true;
    if (action === 'edit') {
      const allowed = new Set([
        '--add-label',
        '--remove-label',
        '--title',
        '--body',
        '--body-file',
      ]);
      for (let index = 0; index < rest.length; index++) {
        const value = rest[index] ?? '';
        if (value.startsWith('-')) {
          if (!allowed.has(value)) return false;
          index++;
        }
      }
      return true;
    }
    if (action === 'comment') return rest.includes('--body') || rest.includes('--body-file');
    if (action === 'create') return true;
    return false;
  }
  if (group === 'workflow' && action === 'run') {
    if (rest[0] !== 'agent-delivery.yml') return false;
    const refIndex = rest.indexOf('--ref');
    if (refIndex < 0 || rest[refIndex + 1] !== 'dev') return false;
    for (const [index, value] of rest.entries()) {
      if (value !== '-f' && value !== '--raw-field') continue;
      const field = rest[index + 1] ?? '';
      if (field.startsWith('action=')) {
        const dispatchAction = field.slice('action='.length);
        if (!(WORKER_DISPATCH_ACTIONS as readonly string[]).includes(dispatchAction)) return false;
      }
      if (
        field.startsWith('request=') ||
        field.startsWith('task=') ||
        field.startsWith('attempt=')
      ) {
        // fixed fields used by the worker dispatch
      }
    }
    return true;
  }
  if (group === 'run' && action === 'rerun') {
    const id = rest.find((value, index) => index === 0 && !value.startsWith('-'));
    return Boolean(id && /^\d+$/u.test(id));
  }
  if (group !== 'api') return false;
  const apiArgs = [action ?? '', ...rest];
  if (apiArgs[0] === 'graphql') {
    if (apiArgs.some((value) => /\bmutation\b/iu.test(value))) return false;
    const query = apiArgs.find((value) => value.startsWith('query='));
    return Boolean(query && query.includes('query'));
  }
  let method = 'GET';
  let path = '';
  const fields: string[] = [];
  for (let index = 0; index < apiArgs.length; index++) {
    const value = apiArgs[index] ?? '';
    if (value === '--method' || value === '-X') {
      method = (apiArgs[++index] ?? '').toUpperCase();
    } else if (value === '-f' || value === '--raw-field' || value === '-F' || value === '--field') {
      fields.push(apiArgs[++index] ?? '');
    } else if (value === '--input' || value === '-') {
      continue;
    } else if (value === '-H' || value === '--header' || value === '--cache') {
      index++;
    } else if (!value.startsWith('-') && !path) {
      path = value;
    }
  }
  if (method === 'GET') return Boolean(path && repoPath(path, repository));
  if (method === 'PATCH' && /^repos\/[^/]+\/[^/]+\/pulls\/\d+$/u.test(path)) {
    if (!repoPath(path, repository)) return false;
    return fields.every((field) => field.startsWith('body=') || field.startsWith('title='));
  }
  if (
    method === 'POST' &&
    /^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/u.test(path) &&
    fields.some((field) => field.startsWith('body='))
  )
    return repoPath(path, repository);
  return false;
}

/** Route existing gh/git calls through the App identity while preserving injectable adapters. */
export function identityTransport(identity: DevIdentity) {
  const run = (binary: string, args: string[]) => {
    if (binary === 'gh') return identity.gh(args);
    if (binary === 'git') return identity.git(args);
    return execute(binary, args);
  };
  const pages = (binary: string, endpoint: string, previewOnly = false) => {
    if (binary !== 'gh') throw new Error('Expected gh pagination');
    const args = [
      'api',
      ...(previewOnly ? ['--cache', '10s'] : []),
      '--paginate',
      '--slurp',
      'repos/{owner}/{repo}/' + endpoint + (endpoint.includes('?') ? '&' : '?') + 'per_page=100',
    ];
    const data: unknown = JSON.parse(identity.gh(args));
    if (!Array.isArray(data) || !data.every(Array.isArray)) throw new Error('Invalid page list');
    return data.flat().map(record);
  };
  return { run, pages, identity };
}
