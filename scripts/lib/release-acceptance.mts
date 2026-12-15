/** Required, product-specific release evidence. Never replay raw host logs in CI. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, appendFileSync, constants, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const required = {
  dsh: [
    'the selected DSH source or installation is a host this package supports',
    'every package the plugin injects ships with the installed DSH',
    'the host seams the plugin binds to still exist',
    'every Client slot the plugin registers still exists',
    'every Client service the plugin injects is still provided',
    'the Client bundle registers through the Web module loader',
  ],
  extension: [
    'browser is up and the host registered',
    'MCP initialized',
    'read the document back through the bridge',
    'popup recent document opened the extension review page',
    'extension and Agent side panel synchronized edits in both directions',
    'URL-only side panel edited the document without a session and recovered on reload',
    'standalone and embedded review pages synchronized with MCP suggestions and decisions',
    'offline call reported EXTENSION_OFFLINE',
    'reconnected and issued a fresh preview link',
    'all assertions passed',
  ],
  companion: [
    'host_relays_mcp_requests_to_the_browser_and_back',
    'rust_companion_matches_the_reference_wire_contract',
    'registering_another_browser_preserves_existing_origins',
  ],
};
type Product = keyof typeof required;

/** Compare individual completion records with an independent list, including the runner outcome. */
export function assess(product: Product, output: string, exit: number | null, digest: string) {
  const lines = output.split(/\r?\n/u);
  const expected = required[product];
  const completed = lines.flatMap((line) => {
    if (product === 'extension') return line.startsWith('e2e: ') ? [line.slice(5)] : [];
    const name = (product === 'dsh' ? /^ok \d+ - (.+)$/u : /^test (.+) \.\.\. ok$/u).exec(
      line,
    )?.[1];
    return name ? [name] : [];
  });
  const missing = expected.filter(
    (name) => completed.filter((actual) => name === actual).length !== 1,
  );
  const skipped = lines.filter((line) => /# (SKIP|TODO)\b|\.\.\. ignored/u.test(line));
  const skipReasons = skipped.map((line) =>
    line.includes('no DSH source')
      ? 'missing_dsh'
      : line.includes('ships no')
        ? 'missing_host_sources'
        : line.includes('# TODO')
          ? 'todo'
          : 'skipped',
  );
  const summary =
    product === 'dsh'
      ? [
          'tests ' + expected.length,
          'pass ' + expected.length,
          'fail 0',
          'cancelled 0',
          'skipped 0',
          'todo 0',
        ].every((row) => lines.includes('# ' + row))
      : product === 'companion'
        ? !lines.some((line) => /\.\.\. ignored|[1-9]\d* ignored;/u.test(line))
        : true;
  const passed =
    exit === 0 &&
    /^[a-f0-9]{64}$/u.test(digest) &&
    expected.length > 0 &&
    !missing.length &&
    summary;
  return {
    product,
    artifactSha256: digest,
    expected: expected.length,
    completed: expected.length - missing.length,
    missing,
    skipReasons: skipReasons.slice(0, expected.length),
    summary,
    exit,
    passed,
  };
}

function fingerprint(file: string) {
  if (!statSync(file).isFile() || !statSync(file).size) throw new Error('invalid_artifact');
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function run(product: Product) {
  const opts = {
    encoding: 'utf8',
    timeout: 900000,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  } as const;
  if (product === 'companion')
    return spawnSync(
      'cargo',
      ['test', '--locked', '--manifest-path', 'apps/cospace-companion/Cargo.toml'],
      opts,
    );
  if (product === 'extension') {
    const chrome = process.env.COSPACE_E2E_CHROME ?? '';
    if (!path.isAbsolute(chrome) || !statSync(chrome, { throwIfNoEntry: false })?.isFile())
      throw new Error('missing_chromium');
    accessSync(chrome, constants.X_OK);
    const extension = process.env.COSPACE_E2E_EXTENSION;
    if (!extension || !statSync(path.join(extension, 'manifest.json')).isFile())
      throw new Error('missing_extension');
    return spawnSync(process.execPath, ['scripts/e2e-companion.mts'], opts);
  }
  const host = process.env.COSPACE_DSH_INSTALL;
  if (
    !host ||
    !path.isAbsolute(host) ||
    !statSync(path.join(host, 'package.json'), { throwIfNoEntry: false })?.isFile()
  )
    throw new Error('missing_dsh');
  const manifest: unknown = JSON.parse(readFileSync(path.join(host, 'package.json'), 'utf8'));
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !('name' in manifest) ||
    typeof manifest.name !== 'string' ||
    !manifest.name.startsWith('@deepseek-ai/dsh') ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string'
  )
    throw new Error('invalid_dsh');
  const build = spawnSync(process.execPath, ['scripts/build-client.mts'], opts);
  if (build.error || build.status !== 0) throw new Error('client_build_failed');
  return spawnSync(
    process.execPath,
    ['--test', '--test-reporter=tap', 'test/dsh-seams.test.ts'],
    opts,
  );
}

/** Run only the selected product gate and emit a bounded summary tied to the staged bytes. */
export function releaseAcceptance(product: string, artifact: string) {
  if (product !== 'dsh' && product !== 'extension' && product !== 'companion')
    throw new Error('unknown_product');
  let digest = '';
  let reason = 'incomplete_evidence';
  let output = '',
    exit: number | null = null;
  try {
    digest = fingerprint(artifact);
    const result = run(product);
    if (fingerprint(artifact) !== digest) throw new Error('artifact_changed');
    output = result.stdout ?? '';
    exit = result.error ? null : result.status;
    if (exit === null) reason = 'interrupted_or_timeout';
    else if (exit !== 0) reason = 'runner_failed';
  } catch (error) {
    reason =
      error instanceof Error && /^[a-z_]+$/u.test(error.message) ? error.message : 'missing_input';
  }
  const report = assess(product, output, exit, digest);
  const json = JSON.stringify({ ...report, reason: report.passed ? 'complete' : reason });
  console.log(json);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, '\n    ' + json + '\n');
  if (report.passed && process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, 'artifact=' + digest + '\n');
  return report.passed ? 0 : 1;
}
