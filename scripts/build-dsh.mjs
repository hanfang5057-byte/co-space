import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import brand from '../packages/brand/metadata.json' with { type: 'json' };

const root = path.resolve(import.meta.dirname, '..');
execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: path.join(root, 'apps/local-server'), stdio: 'inherit' });
const adapter = path.join(root, 'adapters/dsh');
const output = path.join(root, 'dist/dsh-plugin');
// The plugin ships the Local Server runtime, so the daemon version it requests
// must be the Local Server package version, inlined here instead of restated in
// source. A release can then never advertise 0.2.6 while asking for 0.2.5.
const runtimeVersion = JSON.parse(await readFile(path.join(root, 'apps/local-server/package.json'), 'utf8')).version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(runtimeVersion)) throw new Error(`Invalid Local Server runtime version: ${runtimeVersion}`);
await rm(output, { recursive: true, force: true });
await Promise.all([
  mkdir(path.join(output, 'locale'), { recursive: true }),
  mkdir(path.join(output, 'assets'), { recursive: true }),
]);

await build({
  entryPoints: [
    path.join(adapter, 'index.js'),
  ],
  outdir: output,
  outbase: adapter,
  entryNames: '[dir]/[name]',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  packages: 'bundle',
  define: {
    __COSPACE_DSH_WORKSPACE_DEBUG__: process.env.COSPACE_DSH_WORKSPACE_DEBUG === '1' ? 'true' : 'false',
    __COSPACE_RUNTIME_VERSION__: JSON.stringify(runtimeVersion),
  },
  external: ['zod', '@deepseek-ai/schemastery'],
  sourcemap: false,
  logLevel: 'info',
});

const manifest = JSON.parse(await readFile(path.join(adapter, 'package.json'), 'utf8'));
manifest.description = brand.description.en;
delete manifest.private;
await writeFile(path.join(output, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

for (const [locale, language] of [['zh', 'zh'], ['en', 'en']]) {
  const data = JSON.parse(await readFile(path.join(adapter, 'locale', `${locale}.json`), 'utf8'));
  data.meta = {
    ...data.meta,
    title: brand.name[language],
    description: brand.description[language],
  };
  await writeFile(path.join(output, 'locale', `${locale}.json`), `${JSON.stringify(data, null, 2)}\n`);
}

await Promise.all([
  cp(path.join(adapter, 'cordis.patch.yml'), path.join(output, 'cordis.patch.yml')),
  cp(path.join(root, brand.icon), path.join(output, 'icon.svg')),
  cp(path.join(root, 'assets/preview.png'), path.join(output, 'assets/preview.png')),
  cp(path.join(root, 'LICENSE'), path.join(output, 'LICENSE')),
  cp(path.join(adapter, 'README.md'), path.join(output, 'README.md')),
  cp(path.join(root, 'docs'), path.join(output, 'docs'), {
    recursive: true,
    filter: source => !/^docs\/(?:10-workbuddy-connector-development-plan|11-comment-driven-revision-plan)\.md$/.test(path.relative(root, source)),
  }),
  cp(path.join(adapter, 'client.js'), path.join(output, 'client.js')),
  cp(path.join(adapter, 'adapter.json'), path.join(output, 'adapter.json')),
  cp(path.join(root, 'apps/local-server/dist'), path.join(output, 'runtime'), { recursive: true }),
]);
