/** Disposable Chromium lifecycle. Only the private run directory contains runtime details. */
import { cleanDsh, dshAcceptance } from './dsh-acceptance.mts';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  statSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  E2E_SCENARIOS,
  validateScenarioReport,
  type E2EScenarioReport,
} from './lib/companion-e2e-report.mts';
import {
  PAGE_OPERATIONS,
  parsePageCommand,
  type AcceptancePageCommand,
} from './lib/acceptance-page.mts';
import {
  capturePage,
  clickPage,
  evaluatePage,
  extensionIdFromKey,
  listTargets,
  openTarget,
  pageKind,
  pageTargets,
  readPageState,
  SYNTHETIC_PAGE,
  typePage,
  waitForPage,
  type BrowserTarget,
  type PageKind,
} from './lib/cdp-page.mts';

const [action = '', pr = '', sha = '', run = '', ...rest] = process.argv.slice(2);
const host = process.env.COSPACE_E2E_CHROME ?? '';
const valid =
  /^(?:0|[1-9]\d{0,8})$/.test(pr) &&
  /^[a-f0-9]{40}$/.test(sha) &&
  /^[a-zA-Z0-9_-]{1,48}$/.test(run);
const identity = { pr: Number(pr), sha, run };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const key = hash(JSON.stringify(identity)).slice(0, 24);
const base = '/tmp/csa-' + process.getuid?.();
const dir = path.join(base, key);
const file = (name: string) => path.join(dir, name);
const profile = file('profile');
const marker = '--user-data-dir=' + profile;
const owner = JSON.stringify(identity);
const scenario =
  action === 'catalog'
    ? 'catalog'
    : action === 'page'
      ? 'exploration'
      : action === 'dsh' || action === 'cleanup-dsh'
        ? 'dsh-restart'
        : action === 'report'
          ? 'scenario-report'
          : 'chromium-lifecycle';

function result(
  status: 'passed' | 'failed' | 'blocked' | 'not_applicable',
  reason: string,
  port?: number,
  host?: { hostVersion: string; checks: string[] },
) {
  const assertion = { name: reason, status };
  const evidence = JSON.stringify({ ...identity, scenario, assertion });
  const index =
    action === 'report' && valid && status === 'passed'
      ? [{ name: 'lifecycle.json', sha256: hash(evidence) }]
      : [];
  if (index.length) {
    const temp = file(randomUUID());
    writeFileSync(temp, evidence, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file('lifecycle.json'));
  }
  console.log(
    JSON.stringify({
      ...(valid ? identity : {}),
      platform: process.platform,
      arch: process.arch,
      scenario,
      status,
      reason,
      ...(host ? { hostVersion: host.hostVersion } : {}),
      assertions: [...(host?.checks ?? []).map((name) => ({ name, status: 'passed' })), assertion],
      evidence: index,
      ...(port ? { port } : {}),
      ...(valid && action === 'prepare' && status === 'passed'
        ? { directory: dir, ipc: file('home/.cospace-browser-bridge/run/bridge.sock') }
        : {}),
    }),
  );
  if (status === 'failed' || status === 'blocked') process.exitCode = 1;
}

function readScenarioReport():
  { ok: true; report?: E2EScenarioReport; raw: string } | { ok: false } {
  const target = file('scenario.json');
  if (!existsSync(target)) return { ok: true, raw: '' };
  try {
    if (!lstatSync(target).isFile()) return { ok: false };
    const raw = readFileSync(target, 'utf8');
    if (raw.length > 1_000_000) return { ok: false };
    const report = validateScenarioReport(JSON.parse(raw) as unknown);
    return report ? { ok: true, report, raw } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/** Report the lifecycle and any scenario assertions without exposing browser content. */
function reportResult(port?: number) {
  const scenarioResult = existsSync(dir) ? readScenarioReport() : { ok: true as const, raw: '' };
  if (!scenarioResult.ok) return result('blocked', 'invalid_scenario');
  const report = scenarioResult.report;
  if (!report) return result('blocked', 'scenario_missing');
  let status: 'passed' | 'failed' | 'blocked';
  let reason: string;
  if (report.status === 'passed') {
    status = port ? 'passed' : 'failed';
    reason = port ? 'scenario_passed' : 'host_unavailable';
  } else if (report.status === 'failed') {
    status = 'failed';
    reason = 'scenario_failed';
  } else {
    status = 'blocked';
    reason = 'scenario_blocked';
  }
  const assertion = { name: reason, status };
  const assertions = [...report.assertions, assertion];
  const evidence = JSON.stringify({
    ...identity,
    scenario: report.scenario,
    scope: 'scenario',
    assertions,
  });
  const temp = file(randomUUID());
  writeFileSync(temp, evidence, { flag: 'wx', mode: 0o600 });
  renameSync(temp, file('lifecycle.json'));
  const index: { name: string; sha256: string }[] = [
    { name: 'lifecycle.json', sha256: hash(evidence) },
    { name: 'scenario.json', sha256: hash(scenarioResult.raw) },
    ...report.evidence,
  ];
  console.log(
    JSON.stringify({
      ...identity,
      platform: process.platform,
      arch: process.arch,
      scenario: report.scenario,
      scope: 'scenario',
      status,
      reason,
      assertions,
      evidence: index,
      ...(port ? { port } : {}),
    }),
  );
  if (status === 'failed' || status === 'blocked') process.exitCode = 1;
}

function pageResult(
  status: 'passed' | 'failed' | 'blocked',
  reason: string,
  operation: string,
  extra: Record<string, unknown> = {},
  evidence: { name: string; sha256: string }[] = [],
) {
  const assertion = { name: 'page.' + operation, status };
  console.log(
    JSON.stringify({
      ...identity,
      platform: process.platform,
      arch: process.arch,
      scenario: 'exploration',
      operation,
      status,
      reason,
      assertions: [assertion],
      evidence,
      ...extra,
    }),
  );
  if (status === 'failed' || status === 'blocked') process.exitCode = 1;
}

function privateWrite(name: string, data: string) {
  const temp = file(randomUUID());
  writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
  renameSync(temp, file(name));
}

function rememberedTargets(): string[] {
  const target = file('located.json');
  try {
    if (!existsSync(target) || !lstatSync(target).isFile()) return [];
    const value: unknown = JSON.parse(readFileSync(target, 'utf8'));
    if (!Array.isArray(value)) return [];
    return value
      .filter(
        (item): item is string => typeof item === 'string' && /^[A-Fa-f0-9]{8,64}$/.test(item),
      )
      .slice(0, 100);
  } catch {
    return [];
  }
}

function rememberTargets(ids: string[]) {
  try {
    const known = rememberedTargets();
    const next = [...new Set([...known, ...ids])].slice(-100);
    privateWrite('located.json', JSON.stringify(next));
  } catch {
    /* The browser interaction still reports its own bounded result. */
  }
}

function extensionIdForInstance(): string | undefined {
  try {
    const value = readFileSync(file('extension-id'), 'utf8').trim();
    return /^[a-p]{32}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function targetInInstance(
  port: number,
  id: string,
): Promise<{ target?: BrowserTarget; missing?: 'target_missing' | 'instance_mismatch' }> {
  const targets = await listTargets(port);
  const target = targets.find(
    (item) => item.id === id && item.type === 'page' && item.webSocketDebuggerUrl,
  );
  if (target) {
    rememberTargets([id]);
    return { target };
  }
  return { missing: rememberedTargets().includes(id) ? 'target_missing' : 'instance_mismatch' };
}

function boundedErrorReason(error: unknown): string {
  return error instanceof Error && error.message.includes('timed out')
    ? 'timeout'
    : 'inspection_failed';
}

async function runPageAction(port: number, command: AcceptancePageCommand) {
  try {
    if (command.op === 'open') {
      if (command.kind === 'synthetic') {
        const target = await openTarget(port, 'about:blank');
        const body = SYNTHETIC_PAGE.match(/<body>([\s\S]*)<\/body>/)?.[1] ?? '';
        await evaluatePage(
          { debuggerUrl: target.webSocketDebuggerUrl },
          `(() => {
            document.title = 'CoSpace synthetic acceptance';
            document.body.innerHTML = ${JSON.stringify(body)};
            const button = document.getElementById('apply');
            button?.addEventListener('click', () => {
              const input = document.getElementById('name');
              const status = document.getElementById('status');
              if (input instanceof HTMLInputElement && status)
                status.textContent = 'Submitted: ' + input.value;
            });
            return 'ok';
          })()`,
        );
        rememberTargets([target.id]);
        return pageResult('passed', 'opened', 'open', { targetId: target.id, kind: command.kind });
      }
      const extensionId = extensionIdForInstance();
      if (!extensionId) return pageResult('failed', 'extension_unavailable', 'open');
      const address =
        command.kind === 'popup'
          ? `chrome-extension://${extensionId}/popup.html`
          : `chrome-extension://${extensionId}/review.html?id=synthetic-acceptance`;
      const target = await openTarget(port, address);
      rememberTargets([target.id]);
      return pageResult('passed', 'opened', 'open', { targetId: target.id, kind: command.kind });
    }
    if (command.op === 'locate') {
      const targets = (await pageTargets(port)).filter(
        (target) => pageKind(target.url) === command.kind,
      );
      rememberTargets(targets.map((target) => target.id));
      if (!targets.length) return pageResult('failed', 'target_missing', 'locate');
      return pageResult('passed', 'located', 'locate', {
        targets: targets.slice(0, 20).map((target) => ({
          id: target.id,
          kind: command.kind as PageKind,
        })),
      });
    }
    const found = await targetInInstance(port, command.target);
    if (!found.target) return pageResult('failed', found.missing ?? 'target_missing', command.op);
    const { target } = found;
    if (command.op === 'state') {
      const state = await readPageState(target.webSocketDebuggerUrl);
      return pageResult('passed', 'read', command.op, {
        targetId: command.target,
        state,
      });
    }
    if (command.op === 'click') {
      const value = await clickPage(target.webSocketDebuggerUrl, command.selector);
      return value.ok
        ? pageResult('passed', 'clicked', command.op, { targetId: command.target })
        : pageResult('failed', value.reason ?? 'element_not_found', command.op, {
            targetId: command.target,
          });
    }
    if (command.op === 'type') {
      const value = await typePage(target.webSocketDebuggerUrl, command.selector, command.text);
      return value.ok
        ? pageResult('passed', 'typed', command.op, {
            targetId: command.target,
            length: command.text.length,
          })
        : pageResult('failed', value.reason ?? 'element_not_editable', command.op, {
            targetId: command.target,
          });
    }
    if (command.op === 'wait') {
      const value = await waitForPage(
        port,
        target,
        {
          ...(command.selector ? { selector: command.selector } : {}),
          ...(command.text ? { text: command.text } : {}),
        },
        command.timeoutMs,
        'target_missing',
      );
      return value.ok
        ? pageResult('passed', 'matched', command.op, { targetId: command.target })
        : pageResult('failed', value.reason ?? 'timeout', command.op, {
            targetId: command.target,
          });
    }
    const bytes = await capturePage(target.webSocketDebuggerUrl);
    const name = `screenshot-${command.name}.png`;
    const evidence = [{ name, sha256: createHash('sha256').update(bytes).digest('hex') }];
    writeFileSync(file(name), bytes, { mode: 0o600 });
    return pageResult(
      'passed',
      'captured',
      command.op,
      {
        targetId: command.target,
        screenshot: { name, sha256: evidence[0]!.sha256, bytes: bytes.length },
      },
      evidence,
    );
  } catch (error) {
    let reason = boundedErrorReason(error);
    if (command.op !== 'open' && command.op !== 'locate') {
      try {
        const found = await targetInInstance(port, command.target);
        if (!found.target) reason = found.missing ?? 'target_missing';
      } catch {
        reason = 'host_unavailable';
      }
    }
    return pageResult('failed', reason, command.op);
  }
}

function available() {
  try {
    accessSync(host, constants.X_OK);
    return path.isAbsolute(host) && lstatSync(host).isFile();
  } catch {
    return false;
  }
}

function privateDirectory(directory: string) {
  const info = lstatSync(directory);
  return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
}

// Re-discover after an interrupted start. Never signal a PID copied from a state file.
function browsers() {
  const ps = spawnSync('ps', ['-axww', '-o', 'pid=,command='], {
    encoding: 'utf8',
    timeout: 3000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (ps.status !== 0) throw new Error('process-list');
  return ps.stdout.split('\n').flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    const pid = Number(fields[0]);
    return Number.isSafeInteger(pid) &&
      pid > 1 &&
      fields.includes(marker) &&
      fields.includes('--remote-debugging-port=0') &&
      fields.includes('--cospace-run=' + key) &&
      !fields.some((s) => s.startsWith('--type='))
      ? [pid]
      : [];
  });
}

async function probe() {
  try {
    const [raw, endpoint] = readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split(
      '\n',
    );
    const port = Number(raw);
    if (
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !endpoint?.startsWith('/devtools/browser/')
    )
      return;
    const response = await fetch('http://127.0.0.1:' + port + '/json/version', {
      signal: AbortSignal.timeout(600),
      redirect: 'error',
    });
    const value: unknown = await response.json();
    if (
      response.ok &&
      value &&
      typeof value === 'object' &&
      'webSocketDebuggerUrl' in value &&
      value.webSocketDebuggerUrl === 'ws://127.0.0.1:' + port + endpoint
    )
      return port;
  } catch {
    /* Browser still starting or already stopped. */
  }
}

function printCatalog() {
  console.log(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      scenario: 'catalog',
      status: 'passed',
      reason: 'catalog',
      hosts: [
        {
          id: 'browser-extension',
          standard: [...E2E_SCENARIOS],
          exploratory: [...PAGE_OPERATIONS],
        },
        {
          id: 'dsh',
          standard: ['dsh'],
          exploratory: [],
        },
      ],
    }),
  );
}

async function execute() {
  if (action === 'catalog') return printCatalog();
  if (action === 'doctor')
    return result(
      available() ? 'passed' : 'blocked',
      available() ? 'host_available' : 'missing_chromium',
    );
  if (
    !valid ||
    ![
      'prepare',
      'start',
      'stop',
      'inspect',
      'report',
      'cleanup',
      'cleanup-dsh',
      'dsh',
      'page',
    ].includes(action)
  )
    return result('blocked', 'invalid_arguments');
  let pageCommand: AcceptancePageCommand | undefined;
  if (action === 'page') {
    const payload = rest.join(' ');
    if (!payload || payload.length > 4096) return result('blocked', 'invalid_arguments');
    try {
      pageCommand = parsePageCommand(JSON.parse(payload) as unknown);
    } catch {
      return result('blocked', 'invalid_arguments');
    }
    if (!pageCommand) return result('blocked', 'invalid_arguments');
  } else if (rest.length) {
    return result('blocked', 'invalid_arguments');
  }
  if (!existsSync(base)) mkdirSync(base, { mode: 0o700, recursive: true });
  if (!privateDirectory(base)) return result('blocked', 'unsafe_root');
  const lock = new DatabaseSync(path.join(base, key + '.sqlite'));
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch {
      return result('blocked', 'run_busy');
    }
    if (action === 'cleanup-dsh') {
      const state = cleanDsh(dir, sha);
      if (state === 'host_busy' || state === 'owner_mismatch') return result('blocked', state);
      return result('passed', state === 'absent' ? 'already_clean' : 'cleaned');
    }
    if (action === 'dsh') {
      const outcome = await dshAcceptance(dir, sha);
      return result(
        outcome.status,
        outcome.reason,
        undefined,
        outcome.status === 'blocked' ? undefined : outcome,
      );
    }
    // Finish interrupted staging or disposal under the same per-run lock.
    const discard = dir + '.discard';
    const staging = dir + '.staging';
    for (const pending of [discard, staging])
      if (existsSync(pending)) {
        if (!privateDirectory(pending)) return result('blocked', 'unsafe_directory');
        rmSync(pending, { recursive: true, force: true });
      }
    if (!existsSync(dir)) {
      if (action === 'cleanup') return result('passed', 'already_clean');
      if (action !== 'prepare') return result('blocked', 'not_prepared');
      if (!available()) return result('blocked', 'missing_chromium');

      mkdirSync(staging, { mode: 0o700 });
      try {
        for (const child of ['build', 'home', 'profile', 'tmp'])
          mkdirSync(path.join(staging, child), { mode: 0o700 });
        writeFileSync(path.join(staging, 'owner'), owner, { mode: 0o600, flag: 'wx' });
        renameSync(staging, dir);
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
    if (
      !privateDirectory(dir) ||
      !lstatSync(file('owner')).isFile() ||
      readFileSync(file('owner'), 'utf8') !== owner
    )
      return result('blocked', 'owner_mismatch');
    if (action === 'prepare') return result('passed', 'prepared');
    const pids = browsers();
    if (action === 'page') {
      const port = pids.length === 1 ? await probe() : undefined;
      if (!port) return result('failed', 'host_unavailable');
      await runPageAction(port, pageCommand!);
      return;
    }
    if (action === 'cleanup' || action === 'stop') {
      if (pids.length > 1) return result('blocked', 'ambiguous_owner');
      const pid = pids[0];
      if (pid && browsers().includes(pid)) process.kill(pid, 'SIGTERM');
      for (let i = 0; i < 50 && browsers().length; i++) await delay(100);
      // A detached Chromium can stop serving DevTools yet ignore termination.
      // Escalate only for the same unique process still carrying both run markers.
      const remaining = browsers();
      if (pid && remaining.length === 1 && remaining[0] === pid) {
        process.kill(pid, 'SIGKILL');
        for (let i = 0; i < 30 && browsers().length; i++) await delay(100);
      }
      if (browsers().length || (await probe())) return result('blocked', 'host_busy');
      if (action === 'stop') return result('passed', pid ? 'stopped' : 'already_stopped');
      renameSync(dir, discard);
      rmSync(discard, { recursive: true, force: true });
      return result('passed', 'cleaned');
    }
    if (action === 'start') {
      if (!available()) return result('blocked', 'missing_chromium');
      if (pids.length || (await probe())) return result('blocked', 'run_busy');
      if (!['home', 'profile', 'tmp', 'build'].every((name) => privateDirectory(file(name))))
        return result('blocked', 'unsafe_directory');
      const extension: string[] = [];
      let extensionId: string | undefined;
      const extensionPath = process.env.COSPACE_E2E_EXTENSION;
      if (extensionPath !== undefined) {
        try {
          if (!path.isAbsolute(extensionPath)) throw new Error('invalid_extension');
          const resolved = realpathSync(extensionPath);
          const manifestPath = path.join(resolved, 'manifest.json');
          if (!statSync(resolved).isDirectory() || !statSync(manifestPath).isFile())
            throw new Error('invalid_extension');
          try {
            const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
            if (
              manifest !== null &&
              typeof manifest === 'object' &&
              'key' in manifest &&
              typeof manifest.key === 'string'
            )
              extensionId = extensionIdFromKey(manifest.key);
          } catch {
            /* An extension without a readable key is still valid for lifecycle tests. */
          }
          extension.push(
            '--no-sandbox',
            '--disable-gpu',
            '--load-extension=' + resolved,
            '--disable-extensions-except=' + resolved,
          );
        } catch {
          return result('blocked', 'invalid_extension');
        }
      }
      if (extensionId) privateWrite('extension-id', extensionId);
      else rmSync(file('extension-id'), { force: true });
      const child = spawn(
        host,
        [
          '--headless=new',
          '--no-first-run',
          '--no-default-browser-check',
          marker,
          '--remote-debugging-port=0',
          '--cospace-run=' + key,
          ...extension,
          ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
          'about:blank',
        ],
        {
          detached: true,
          stdio: 'ignore',
          cwd: file('build'),
          env: {
            PATH: process.env.PATH,
            HOME: file('home'),
            CHROME_CONFIG_HOME: file('home/.config'),
            TMPDIR: file('tmp'),
            XDG_CONFIG_HOME: file('home/.config'),
            XDG_DATA_HOME: file('home/.local/share'),
            XDG_CACHE_HOME: file('home/.cache'),
            COSPACE_BROWSER_PROFILE: 'run',
          },
        },
      );
      let failed = false;
      child.once('error', () => {
        failed = true;
      });
      child.unref();
      for (let i = 0; i < 100 && !failed && child.exitCode === null; i++) {
        const port = await probe();
        if (port && child.pid && browsers().includes(child.pid))
          return result('passed', 'started', port);
        await delay(100);
      }
      return result('failed', 'start_failed');
    }
    if (action === 'report') return reportResult(pids.length === 1 ? await probe() : undefined);
    const port = pids.length === 1 ? await probe() : undefined;
    return port ? result('passed', 'host_responded', port) : result('failed', 'host_unavailable');
  } finally {
    lock.close();
  }
}
try {
  if (!['darwin', 'linux'].includes(process.platform))
    result('not_applicable', 'unsupported_platform');
  else await execute();
} catch {
  result('blocked', 'resource_error');
}
