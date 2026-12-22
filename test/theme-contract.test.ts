import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extensionColorProblems } from '../scripts/lib/extension-theme.mts';
import { checkTheme } from '../scripts/check-theme.mts';
import {
  PUBLIC_TOKENS,
  REQUIRED_TOKENS,
  ROOT_CLASS,
  SURFACE_ATTRIBUTE,
  SURFACES,
  THEME_CONTRACT_VERSION,
  normalizeTheme,
  themeRootProps,
  themeStyle,
} from '../packages/review-ui/src/theme/index.ts';
import manifest from '../packages/review-ui/src/theme/tokens.json' with { type: 'json' };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A throwaway repository root that keeps the real theme defaults but swaps the
 * component stylesheet, so one contract rule can be exercised in isolation.
 * @param {import('node:test').TestContext} t - owning test, for cleanup.
 * @param {string} componentCss - contents for `packages/review-ui/src/space.css`.
 * @returns {Promise<string>} fixture root.
 */
async function themeFixture(t: import('node:test').TestContext, componentCss: string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cospace-theme-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const themeDir = path.join(dir, 'packages/review-ui/src/theme');
  await mkdir(themeDir, { recursive: true });
  await mkdir(path.join(dir, 'adapters/dsh/client'), { recursive: true });
  for (const file of ['tokens.json', 'base.css']) {
    await copyFile(
      path.join(root, 'packages/review-ui/src/theme', file),
      path.join(themeDir, file),
    );
  }
  await writeFile(path.join(dir, 'packages/review-ui/src/space.css'), componentCss);
  await writeFile(path.join(dir, 'adapters/dsh/client/tool-views.css'), '');
  return dir;
}

test('the repository obeys the theme contract', async () => {
  const { problems } = await checkTheme();
  assert.deepEqual(problems, []);
});

test('component styles read font tokens instead of naming a family', async (t) => {
  const literal = await themeFixture(t, '.space-probe { font-family: Georgia, serif; }\n');
  const rejected = await checkTheme({ root: literal });
  assert.ok(
    rejected.problems.some((problem) => problem.includes('names a font family directly')),
    rejected.problems.join('\n'),
  );

  const tokenized = await themeFixture(
    t,
    [
      '.space-probe { font-family: var(--cospace-font-ui); }',
      '.space-probe-code { font: 500 10px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; }',
      '.space-probe-inherit { font: inherit; }',
      '',
    ].join('\n'),
  );
  const allowed = await checkTheme({ root: tokenized });
  assert.deepEqual(allowed.problems, []);
});

test('the manifest and the module agree on the contract surface', () => {
  assert.equal(THEME_CONTRACT_VERSION, manifest.version);
  assert.equal(ROOT_CLASS, manifest.rootClass);
  assert.equal(SURFACE_ATTRIBUTE, manifest.surfaceAttribute);
  assert.deepEqual([...SURFACES], manifest.surfaces);
  assert.deepEqual(
    [...PUBLIC_TOKENS],
    Object.keys(manifest.tokens).map((name) => `${manifest.prefix}${name}`),
  );
  assert.ok(REQUIRED_TOKENS.length >= 16, 'the palette is the part every host must be able to set');
  for (const token of REQUIRED_TOKENS) assert.ok(PUBLIC_TOKENS.includes(token));
});

test('the DSH host pack maps every required token', async () => {
  const css = await readFile(path.join(root, 'adapters/dsh/client/theme.css'), 'utf8');
  for (const token of REQUIRED_TOKENS) {
    assert.match(css, new RegExp(`${token}\\s*:`), `DSH theme must set ${token}`);
  }
});

test('themeStyle accepts short and full names and rejects unknown tokens', () => {
  assert.deepEqual(themeStyle({ accent: '#123456' }), { '--cospace-accent': '#123456' });
  assert.deepEqual(themeStyle({ '--cospace-accent': '#123456' }), {
    '--cospace-accent': '#123456',
  });
  assert.throws(() => themeStyle({ structure: '1px' }), /Unknown CoSpace theme token/);
  assert.throws(() => themeStyle({ accent: '#123; }' }), /Invalid value/);
});

test('a host theme resolves to one marked root', () => {
  const theme = normalizeTheme({
    tokens: { accent: '#123456', 'surface-paper': '#ffffff' },
    surface: 'sidebar',
  });
  assert.deepEqual(theme.style, {
    '--cospace-accent': '#123456',
    '--cospace-surface-paper': '#ffffff',
  });
  assert.equal(theme.surface, 'sidebar');
  assert.deepEqual(themeRootProps('page'), { className: ROOT_CLASS, [SURFACE_ATTRIBUTE]: 'page' });
  assert.deepEqual(themeRootProps('inline', { className: 'space-ref-card' }), {
    className: `${ROOT_CLASS} space-ref-card`,
    [SURFACE_ATTRIBUTE]: 'inline',
  });
  assert.throws(() => themeRootProps('dialog'), /Unknown CoSpace surface/);
  assert.throws(() => normalizeTheme({ surface: 'dialog' }), /Unknown CoSpace surface/);
});

test('extension rejects bypasses, literal artwork and missing dark tokens', async (t) => {
  const dir = await themeFixture(t, '');
  const ext = path.join(dir, 'apps/browser-extension');
  await mkdir(ext, { recursive: true });
  await writeFile(
    path.join(ext, 'ui.css'),
    '.bad { background:var(--cospace-surface-rail);color:#fff }',
  );
  await writeFile(path.join(ext, 'conflict-page.tsx'), '<path fill="#abc"/>');
  const tokens = await readFile(path.join(root, 'apps/browser-extension/popup-tokens.css'), 'utf8');
  await writeFile(
    path.join(ext, 'popup-tokens.css'),
    tokens.replace(/(@media[^]*?)--cospace-surface-rail:[^;]+;/, '$1'),
  );
  const { problems } = await checkTheme({ root: dir });
  for (const reason of [
    'ui.css: direct',
    'ui.css: literal',
    'conflict-page.tsx: literal',
    'missing dark --cospace-surface-rail',
  ])
    assert.ok(
      problems.some((p) => p.includes(reason)),
      reason,
    );
});

test('extension rejects named colors', () => {
  assert.ok(extensionColorProblems('ui.css', '.item {color: rebeccapurple}', '').length);
});
test('extension consumers cannot override shared colors', () => {
  assert.ok(
    extensionColorProblems('ui.css', '.cospace-theme {--cospace-text-primary: Canvas}', '').some(
      (p) => p.includes('override'),
    ),
  );
});
