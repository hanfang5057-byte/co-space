/**
 * Keep the copy that describes CoSpace's two surfaces consistent.
 *
 * CoSpace publishes two surfaces — a DSH plugin and a browser extension — that
 * describe the same product in separate READMEs, a Chrome Web Store listing and
 * the site. Facts such as the official host, the market index URL, the product
 * name, released versions, the backup limit, installer flags and privacy claims
 * must agree everywhere. Known divergences are recorded in
 * `docs/copy-drift.json`; an entry fails this check once the divergence is
 * fixed, so the list only shrinks.
 *
 * Usage: node scripts/check-copy.mts
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Facts every published surface must agree on. */
export const TARGETS = Object.freeze({
  siteBase: 'https://cospace.hakov.cn',
  marketIndex: 'https://cospace.hakov.cn/market/index.json',
  productName: 'CoSpace',
  storeName: 'CoSpace · AI 文档协作',
  storeNameEn: 'CoSpace · AI Document Workspace',
  backupLimitMb: 32,
});

/**
 * Files whose copy a user reads before or while installing CoSpace.
 *
 * `artifacts/` is ignored, so the Chrome Web Store submission draft lives only
 * on the maintainer's machine; this check cannot require it in CI.
 */
const SURFACES = Object.freeze([
  'README.md',
  'README.en.md',
  'adapters/dsh/README.md',
  'apps/browser-extension/README.md',
  'apps/browser-extension/STORE_LISTING.md',
  'apps/cospace-companion/README.md',
  'apps/site/index.html',
  'apps/site/en.html',
  'apps/site/privacy.html',
  'apps/site/Site.tsx',
  'apps/site/copy.tsx',
  'packages/locales/extension/en.json',
  'packages/locales/extension/zh.json',
  'packages/locales/review/en.json',
  'packages/locales/review/zh.json',
  'packages/brand/metadata.json',
  'market/index.json',
] as const);

/** Files whose numbers a user reads; every `N MB` must match the limit. */
const BACKUP_FILES = Object.freeze([
  'packages/locales/review/en.json',
  'packages/locales/review/zh.json',
  'apps/browser-extension/README.md',
  'apps/browser-extension/STORE_LISTING.md',
  'apps/site/Site.tsx',
] as const);

/** Rules a reviewed drift entry may use. */
const DRIFT_RULES = Object.freeze(
  new Set([
    'site-base',
    'market-index',
    'product-name',
    'store-name',
    'plugin-version',
    'privacy-facts',
  ]),
);

/** A divergence between a published surface and a target fact. */
export interface Finding {
  rule: string;
  file: string;
  line: number;
  text: string;
  expected: string;
}

/** A reviewed divergence recorded in `docs/copy-drift.json`. */
export interface DriftEntry {
  rule: string;
  file: string;
  match?: string;
  expected: string;
  reason: string;
  owner: string;
  expires: string;
}

/** Required copy for one file: a stable label and how to recognise it. */
interface Requirement {
  file: string;
  label: string;
  test: (text: string) => boolean;
}

const textCache = new Map<string, string>();

async function fileText(file: string): Promise<string> {
  const cached = textCache.get(file);
  if (cached !== undefined) return cached;
  const text = await readFile(path.join(root, file), 'utf8');
  textCache.set(file, text);
  return text;
}

function clip(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed;
}

async function scan(
  rule: string,
  file: string,
  pattern: RegExp,
  expected: string,
): Promise<Finding[]> {
  const found: Finding[] = [];
  const lines = (await fileText(file)).split('\n');
  for (const [index, line] of lines.entries()) {
    pattern.lastIndex = 0;
    if (!pattern.test(line)) continue;
    found.push({ rule, file, line: index + 1, text: clip(line), expected });
  }
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await fileText(file)) as unknown;
}

async function readVersionField(file: string): Promise<string> {
  const value = await readJson(file);
  if (!isRecord(value) || typeof value.version !== 'string') {
    throw new Error(`${file}: expected an object with a string "version"`);
  }
  return value.version;
}

async function readCargoVersion(file: string): Promise<string> {
  const match = /^version\s*=\s*"([^"]+)"/m.exec(await fileText(file));
  const version = match?.[1];
  if (version === undefined) throw new Error(`${file}: expected a package version`);
  return version;
}

async function readMarketVersions(name: string): Promise<string[]> {
  const value = await readJson('market/index.json');
  if (!isRecord(value) || !Array.isArray(value.plugins)) {
    throw new Error('market/index.json: expected a plugins array');
  }
  const plugin = value.plugins.find((entry) => isRecord(entry) && entry.name === name);
  if (!isRecord(plugin) || !Array.isArray(plugin.versions) || plugin.versions.length === 0) {
    throw new Error(`market/index.json: no published versions for ${name}`);
  }
  return plugin.versions.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.version !== 'string') {
      throw new Error(`market/index.json: ${name} has an entry without a version string`);
    }
    return entry.version;
  });
}

async function collectSiteBase(): Promise<Finding[]> {
  const found: Finding[] = [];
  for (const file of SURFACES) {
    found.push(
      ...(await scan('site-base', file, /hanfang5057-byte\.github\.io/, TARGETS.siteBase)),
    );
  }
  return found;
}

async function collectMarketIndex(): Promise<Finding[]> {
  const found: Finding[] = [];
  const pattern = /https?:\/\/[^\s)"'<>]*market\/index\.json/g;
  for (const file of SURFACES) {
    const lines = (await fileText(file)).split('\n');
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(pattern)) {
        const url = match[0];
        if (url.startsWith(TARGETS.siteBase) || url.startsWith('https://cdn.dsh.so/')) continue;
        found.push({
          rule: 'market-index',
          file,
          line: index + 1,
          text: clip(line),
          expected: TARGETS.marketIndex,
        });
      }
    }
  }
  return found;
}

async function collectProductName(): Promise<Finding[]> {
  const found: Finding[] = [];
  for (const file of SURFACES) {
    found.push(...(await scan('product-name', file, /智联文档空间/, TARGETS.productName)));
  }
  return found;
}

async function collectStoreName(): Promise<Finding[]> {
  const found: Finding[] = [];
  for (const file of SURFACES) {
    found.push(...(await scan('store-name', file, /CoSpace：AI 文档协作/, TARGETS.storeName)));
    found.push(
      ...(await scan('store-name', file, /CoSpace:\s*AI Document Workspace/, TARGETS.storeNameEn)),
    );
  }
  return found;
}

async function collectPluginVersion(): Promise<Finding[]> {
  const candidate = await readVersionField('release/npm-version.json');
  const published = await readMarketVersions('dsh-plugin-space');
  const latestPublished = published.at(-1);
  const found: Finding[] = [];
  const pattern = /dsh-plugin-space@(\d+\.\d+\.\d+)/g;
  for (const file of SURFACES) {
    // The package README ships with the release that is being prepared, so it
    // may name the release intent before npm publishes it. Public surfaces may
    // name either that intent or the latest published version, but not an older
    // published version: that is the drift this check exists to catch.
    const versions =
      file === 'adapters/dsh/README.md'
        ? [candidate]
        : [candidate, ...(latestPublished === undefined ? [] : [latestPublished])];
    const lines = (await fileText(file)).split('\n');
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(pattern)) {
        if (match[1] !== undefined && versions.includes(match[1])) continue;
        found.push({
          rule: 'plugin-version',
          file,
          line: index + 1,
          text: clip(line),
          expected: `dsh-plugin-space@${candidate} or @${latestPublished ?? candidate}`,
        });
      }
    }
  }
  return found;
}

async function collectBackupLimit(): Promise<Finding[]> {
  const found: Finding[] = [];
  const pattern = /(\d+)\s?MB/g;
  for (const file of BACKUP_FILES) {
    const lines = (await fileText(file)).split('\n');
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(pattern)) {
        if (Number(match[1]) === TARGETS.backupLimitMb) continue;
        found.push({
          rule: 'backup-limit',
          file,
          line: index + 1,
          text: clip(line),
          expected: `${TARGETS.backupLimitMb} MB`,
        });
      }
    }
  }
  return found;
}

async function collectRequirements(rule: string, requirements: Requirement[]): Promise<Finding[]> {
  const found: Finding[] = [];
  for (const requirement of requirements) {
    if (requirement.test(await fileText(requirement.file))) continue;
    found.push({
      rule,
      file: requirement.file,
      line: 0,
      text: `missing: ${requirement.label}`,
      expected: requirement.label,
    });
  }
  return found;
}

async function collectInstallCommands(): Promise<Finding[]> {
  const prompts = ['packages/locales/extension/en.json', 'packages/locales/extension/zh.json'];
  const requirements: Requirement[] = [];
  for (const file of prompts) {
    requirements.push(
      {
        file,
        label: 'installer script command',
        test: (text) => text.includes(`${TARGETS.siteBase}/install/install.sh`),
      },
      {
        file,
        label: 'Windows installer command',
        test: (text) => text.includes(`${TARGETS.siteBase}/install/install.ps1`),
      },
      {
        file,
        label: 'extension id flag (macOS/Linux)',
        test: (text) => text.includes('--extension-id'),
      },
      {
        file,
        label: 'extension id flag (Windows)',
        test: (text) => text.includes('-ExtensionId'),
      },
    );
  }
  requirements.push({
    file: 'install/install.sh',
    label: 'macOS/Linux extension id flag',
    test: (text) => text.includes('--extension-id'),
  });
  requirements.push({
    file: 'install/install.ps1',
    label: 'Windows extension id flag',
    test: (text) => text.includes('-ExtensionId'),
  });
  return collectRequirements('install-commands', requirements);
}

async function collectPrivacyFacts(): Promise<Finding[]> {
  return collectRequirements('privacy-facts', [
    {
      file: 'apps/browser-extension/README.md',
      label: 'IndexedDB storage',
      test: (text) => text.includes('IndexedDB'),
    },
    {
      file: 'apps/browser-extension/README.md',
      label: 'backup limit',
      test: (text) => text.includes(`${TARGETS.backupLimitMb} MB`),
    },
    {
      file: 'apps/browser-extension/README.md',
      label: 'statement that pages are not read',
      test: (text) => /does not read|never reads/i.test(text),
    },
    {
      file: 'apps/browser-extension/STORE_LISTING.md',
      label: 'IndexedDB storage',
      test: (text) => text.includes('IndexedDB'),
    },
    {
      file: 'apps/browser-extension/STORE_LISTING.md',
      label: 'statement that pages are not read',
      test: (text) => /读取当前网页|does not read/i.test(text),
    },
    {
      file: 'apps/site/Site.tsx',
      label: 'IndexedDB storage',
      test: (text) => text.includes('IndexedDB'),
    },
    {
      file: 'apps/site/Site.tsx',
      label: 'statement that pages are not read',
      test: (text) => /不读取当前网页|does not read/i.test(text),
    },
    {
      file: 'apps/site/Site.tsx',
      label: 'DSH plugin storage location',
      test: (text) => text.includes('review.sqlite'),
    },
    {
      file: 'apps/site/Site.tsx',
      label: 'Microsoft Edge build coverage',
      test: (text) => text.includes('Microsoft Edge'),
    },
    {
      file: 'adapters/dsh/README.md',
      label: 'plugin data location',
      test: (text) => text.includes('review.sqlite'),
    },
    {
      file: 'adapters/dsh/README.md',
      label: 'plugin data and privacy statement',
      test: (text) => /privacy|隐私/i.test(text),
    },
    {
      file: 'adapters/dsh/README.md',
      label: 'link to the consolidated privacy notice',
      test: (text) => text.includes('privacy/browser-extension'),
    },
  ]);
}

function compareChain(
  name: string,
  versions: readonly { file: string; version: string }[],
): Finding[] {
  const first = versions[0];
  if (first === undefined) return [];
  const found: Finding[] = [];
  for (const item of versions) {
    if (item.version === first.version) continue;
    found.push({
      rule: 'version',
      file: item.file,
      line: 0,
      text: `${name} ${item.version}`,
      expected: `${name} ${first.version} (from ${first.file})`,
    });
  }
  return found;
}

async function collectVersions(): Promise<Finding[]> {
  const found: Finding[] = [];
  const plugin = await readVersionField('release/npm-version.json');
  found.push(
    ...compareChain('plugin', [
      { file: 'release/npm-version.json', version: plugin },
      {
        file: 'adapters/dsh/package.json',
        version: await readVersionField('adapters/dsh/package.json'),
      },
    ]),
  );
  const extension = await readVersionField('release/browser-extension-version.json');
  found.push(
    ...compareChain('extension', [
      { file: 'release/browser-extension-version.json', version: extension },
      {
        file: 'apps/browser-extension/package.json',
        version: await readVersionField('apps/browser-extension/package.json'),
      },
      {
        file: 'apps/browser-extension/manifest.json',
        version: await readVersionField('apps/browser-extension/manifest.json'),
      },
    ]),
  );
  const companion = await readVersionField('release/cospace-companion-version.json');
  found.push(
    ...compareChain('companion', [
      { file: 'release/cospace-companion-version.json', version: companion },
      {
        file: 'apps/cospace-companion/Cargo.toml',
        version: await readCargoVersion('apps/cospace-companion/Cargo.toml'),
      },
    ]),
  );
  return found;
}

/** Local download staging is generated and ignored; only warn when it lags. */
async function stagingNote(expected: string): Promise<string | null> {
  const file = 'apps/site/downloads/browser-companion/latest.txt';
  try {
    const version = (await readFile(path.join(root, file), 'utf8')).trim();
    if (version === expected) return null;
    return `${file} is ${version} but the release marker is ${expected}; run scripts/fetch-companion-assets.mts before deploying`;
  } catch {
    return null;
  }
}

function formatFinding(finding: Finding): string {
  const location = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
  return `[${finding.rule}] ${location} expected ${finding.expected} — ${finding.text}`;
}

/** Apply reviewed drift entries and report anything unexplained. */
export function applyDrift(
  findings: readonly Finding[],
  entries: readonly DriftEntry[],
  now: Date,
): string[] {
  const problems: string[] = [];
  const used = new Set<number>();
  for (const finding of findings) {
    const index = entries.findIndex(
      (entry) =>
        entry.rule === finding.rule &&
        entry.file === finding.file &&
        (entry.match === undefined || finding.text.includes(entry.match)),
    );
    if (index >= 0) {
      used.add(index);
      continue;
    }
    problems.push(formatFinding(finding));
  }
  for (const [index, entry] of entries.entries()) {
    if (!used.has(index)) {
      problems.push(`[drift] ${entry.file}: ${entry.rule} entry no longer matches; remove it`);
    }
    const expires = Date.parse(`${entry.expires}T23:59:59Z`);
    if (!Number.isFinite(expires)) {
      problems.push(`[drift] ${entry.file}: invalid expires ${JSON.stringify(entry.expires)}`);
    } else if (expires < now.getTime()) {
      problems.push(`[drift] ${entry.file}: ${entry.rule} entry expired on ${entry.expires}`);
    }
  }
  return problems;
}

/** Validate the reviewed drift file before it can suppress anything. */
function parseDrift(value: unknown): DriftEntry[] {
  if (!isRecord(value) || value.format !== 1 || !Array.isArray(value.drift)) {
    throw new Error('docs/copy-drift.json: expected { "format": 1, "drift": [ ... ] }');
  }
  const entries: DriftEntry[] = [];
  for (const [index, raw] of value.drift.entries()) {
    if (!isRecord(raw)) throw new Error(`docs/copy-drift.json: drift[${index}] is not an object`);
    const { rule, file, match, expected, reason, owner, expires } = raw;
    if (typeof rule !== 'string' || !DRIFT_RULES.has(rule)) {
      throw new Error(`docs/copy-drift.json: drift[${index}].rule is not a known rule`);
    }
    for (const [key, field] of Object.entries({ file, expected, reason, owner, expires })) {
      if (typeof field !== 'string' || field.length === 0) {
        throw new Error(`docs/copy-drift.json: drift[${index}].${key} must be a non-empty string`);
      }
    }
    if (match !== undefined && (typeof match !== 'string' || match.length === 0)) {
      throw new Error(`docs/copy-drift.json: drift[${index}].match must be a non-empty string`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(expires))) {
      throw new Error(`docs/copy-drift.json: drift[${index}].expires must be YYYY-MM-DD`);
    }
    entries.push({
      rule,
      file: String(file),
      ...(match === undefined ? {} : { match: String(match) }),
      expected: String(expected),
      reason: String(reason),
      owner: String(owner),
      expires: String(expires),
    });
  }
  return entries;
}

/** Collect every copy finding across the published surfaces. */
export async function collect(): Promise<Finding[]> {
  return [
    ...(await collectSiteBase()),
    ...(await collectMarketIndex()),
    ...(await collectProductName()),
    ...(await collectStoreName()),
    ...(await collectPluginVersion()),
    ...(await collectBackupLimit()),
    ...(await collectInstallCommands()),
    ...(await collectPrivacyFacts()),
    ...(await collectVersions()),
  ];
}

async function main(): Promise<void> {
  const findings = await collect();
  const entries = parseDrift(await readJson('docs/copy-drift.json'));
  const problems = applyDrift(findings, entries, new Date());
  const suppressed =
    findings.length - problems.filter((problem) => !problem.startsWith('[drift]')).length;
  if (problems.length > 0) {
    for (const problem of problems) console.error(`copy-check: ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `copy-check: ${findings.length} finding(s), ${suppressed} reviewed drift, ${entries.length} entries`,
  );
  const note = await stagingNote(await readVersionField('release/cospace-companion-version.json'));
  if (note) console.warn(`copy-check: note: ${note}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
