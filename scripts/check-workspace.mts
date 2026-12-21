/**
 * Run the workspace checks concurrently without changing what they verify.
 *
 * `npm run check` still runs the npm `precheck` lifecycle first. The checks
 * below are independent and write only to their own caches or temporary
 * directories, so they can share the runner's CPUs instead of running in a
 * serial chain. The Rust Companion build starts immediately and overlaps the
 * static checks because the MCP conformance tests need its binary.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { eslintInvocation } from './lib/workspace-lint.mts';

const root = path.resolve(import.meta.dirname, '..');
const node = process.execPath;
const tsc = path.join(root, 'node_modules/typescript/bin/tsc');
const prettier = path.join(root, 'node_modules/prettier/bin/prettier.cjs');
const lint = eslintInvocation(root);
const companionManifest = 'apps/cospace-companion/Cargo.toml';
const companionBinary = path.join(
  root,
  'apps/cospace-companion/target/debug',
  process.platform === 'win32' ? 'cospace-companion.exe' : 'cospace-companion',
);

interface Task {
  name: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

interface TaskResult {
  name: string;
  code: number;
}

function runTask(task: Task): Promise<TaskResult> {
  console.log(`[check] start ${task.name}`);
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let output = '';
    const child = spawn(task.command, task.args, {
      cwd: root,
      env: task.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      output += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      output += String(chunk);
    });
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      console.log(
        `[check] ${code === 0 ? 'pass' : 'fail'} ${task.name} (${((Date.now() - started) / 1000).toFixed(1)}s)`,
      );
      if (output) {
        process.stdout.write(output);
        if (!output.endsWith('\n')) process.stdout.write('\n');
      }
      resolve({ name: task.name, code });
    };
    child.once('error', (error) => {
      output += `${error.message}\n`;
      finish(1);
    });
    child.once('close', (code, signal) => finish(code ?? (signal ? 1 : 0)));
  });
}

const stages = [
  'static',
  'static-types',
  'static-checks',
  'coverage',
  'architecture',
  'architecture-core',
  'architecture-api',
  'other',
  'other-browser',
  'other-popup',
  'other-tooling-a',
  'other-tooling-b',
];
const stageIndex = process.argv.indexOf('--stage');
const stage = stageIndex >= 0 ? process.argv[stageIndex + 1] : undefined;
if (stage !== undefined && !stages.includes(stage)) {
  console.error(`Usage: node scripts/check-workspace.mts [--stage ${stages.join('|')}]`);
  process.exit(2);
}

const typecheckTasks: Task[] = [
  { name: 'typecheck', command: node, args: [tsc, '--noEmit'] },
  {
    name: 'typecheck:review-core',
    command: node,
    args: [tsc, '-p', 'packages/review-core/tsconfig.json'],
  },
  { name: 'lint', command: lint.command, args: lint.args },
];

const checkTasks: Task[] = [
  {
    name: 'format:check',
    command: node,
    args: [
      prettier,
      '--check',
      '**/*.{ts,tsx,mts,cts}',
      '--cache',
      '--cache-location',
      '.cache/prettier',
      '--cache-strategy',
      'content',
    ],
  },
  {
    name: 'check:install-commands',
    command: node,
    args: ['scripts/sync-install-commands.mts', '--check'],
  },
  { name: 'check:copy', command: node, args: ['scripts/check-copy.mts'] },
  { name: 'check:residue', command: node, args: ['scripts/check-residue.mts'] },
];

const staticTasks: Task[] = [...typecheckTasks, ...checkTasks];

const precheckTasks: Task[] = [
  { name: 'check:agents', command: node, args: ['scripts/generate-agents.mts', '--check'] },
  {
    name: 'check:popup-tokens',
    command: node,
    args: ['scripts/generate-popup-tokens.mts', '--check'],
  },
  { name: 'check:locales', command: node, args: ['scripts/check-locales.mjs'] },
  { name: 'check:site-base', command: node, args: ['scripts/check-site-base.mts'] },
  {
    name: 'check:companion-codes',
    command: node,
    args: ['scripts/generate-companion-codes.mts', '--check'],
  },
  {
    name: 'check:mcp-contract',
    command: node,
    args: ['scripts/generate-mcp-contract.mts', '--check'],
  },
  { name: 'sync-market', command: node, args: ['scripts/sync-market.mts', '--check'] },
  { name: 'check-node-floor', command: node, args: ['scripts/check-node-floor.mts'] },
  { name: 'verify:architecture', command: node, args: ['scripts/verify-adapter-boundaries.mts'] },
];

if (stage === 'static' || stage === 'static-types' || stage === 'static-checks') {
  const tasks =
    stage === 'static'
      ? [...precheckTasks, ...staticTasks]
      : stage === 'static-types'
        ? typecheckTasks
        : [...precheckTasks, ...checkTasks];
  const results = await Promise.all(tasks.map(runTask));
  if (results.some((result) => result.code !== 0)) process.exitCode = 1;
} else {
  const needsCompanionBuild =
    !stage?.startsWith('architecture') &&
    !stage?.startsWith('other') &&
    !process.env.COSPACE_COMPANION_BIN;
  const companionBuild = needsCompanionBuild
    ? runTask({
        name: 'companion:build',
        command: 'cargo',
        args: ['build', '--locked', '--manifest-path', companionManifest],
      })
    : Promise.resolve<TaskResult>({ name: 'companion:build', code: 0 });

  const testEnv: NodeJS.ProcessEnv = { ...process.env };
  if (stage === 'coverage') {
    testEnv.COSPACE_CHECK_COVERAGE = '1';
    testEnv.COSPACE_CHECK_SUITE = 'coverage';
  } else if (stage?.startsWith('architecture') || stage?.startsWith('other')) {
    testEnv.COSPACE_CHECK_SUITE = stage;
    delete testEnv.COSPACE_CHECK_COVERAGE;
  }
  if (needsCompanionBuild) testEnv.COSPACE_COMPANION_BIN = companionBinary;
  const testTask: Task = {
    name: 'test',
    command: node,
    args: ['scripts/check-scope.mts', 'scope', 'node'],
    env: testEnv,
  };

  const staticResults = stage === undefined ? staticTasks.map(runTask) : [];
  const testResult = companionBuild.then((build) =>
    build.code === 0 ? runTask(testTask) : Promise.resolve<TaskResult>({ name: 'test', code: 1 }),
  );
  const results = await Promise.all([...staticResults, companionBuild, testResult]);
  if (results.some((result) => result.code !== 0)) process.exitCode = 1;
}
