import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import brand from '../packages/brand/metadata.json' with { type: 'json' };
import { fileURLToPath } from 'node:url';
import { npmLatest, renderStableSite, validateStableSite } from './site-install-policy.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'apps/site/dist');

await rm(output, { recursive: true, force: true });
await mkdir(path.join(output, 'assets'), { recursive: true });
await mkdir(path.join(output, 'privacy/browser-extension'), { recursive: true });
await Promise.all([
  cp(path.join(root, 'apps/site/styles.css'), path.join(output, 'styles.css')),
  cp(path.join(root, brand.icon), path.join(output, 'assets/cospace-icon.svg')),
  cp(path.join(root, 'assets/preview.png'), path.join(output, 'assets/preview.png')),
  cp(
    path.join(root, 'assets/preview-desktop.png'),
    path.join(output, 'assets/preview-desktop.png'),
  ),
]);
await mkdir(path.join(output, 'privacy/browser-extension'), { recursive: true });
for (const [entry, outfile] of [
  ['site-entry.tsx', 'site.js'],
  ['privacy-entry.tsx', 'privacy.js'],
] as const) {
  await build({
    entryPoints: [path.join(root, 'apps/site', entry)],
    outfile: path.join(output, outfile),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });
}

const rendererPath = path.join(root, '.site-render-pages.mjs');
await build({
  entryPoints: [path.join(root, 'apps/site/render-entry.tsx')],
  outfile: rendererPath,
  bundle: true,
  external: ['react', 'react-dom'],
  format: 'esm',
  platform: 'node',
  target: 'node22',
});
try {
  const renderer = (await import(pathToFileURL(rendererPath).href)) as {
    renderSite: () => string;
    renderPrivacyPage: () => string;
  };
  const siteSource = await readFile(path.join(root, 'apps/site/index.html'), 'utf8');
  const siteMarkup = renderer.renderSite();
  const siteHtml = siteSource.replace(
    '<div id="root"></div>',
    `<div id="root">${siteMarkup}</div>`,
  );
  const useRegistryLatest = process.argv.includes('--registry-latest');
  const stableSite = useRegistryLatest
    ? renderStableSite(siteHtml, npmLatest('dsh-plugin-space'))
    : siteHtml;
  validateStableSite(stableSite);
  if (/\{\{[A-Z_]+\}\}/.test(stableSite))
    throw new Error('The site build left an unresolved placeholder in index.html');
  await writeFile(path.join(output, 'index.html'), stableSite);
  if (useRegistryLatest) {
    const latestCompanionVersion = npmLatest('agent-co-space');
    const installDirectory = path.join(output, 'install');
    await mkdir(installDirectory, { recursive: true });
    await writeFile(
      path.join(installDirectory, 'latest.json'),
      `${JSON.stringify({ schemaVersion: 1, companionVersion: latestCompanionVersion }, null, 2)}\n`,
    );
  }

  const privacySource = await readFile(path.join(root, 'apps/site/privacy.html'), 'utf8');
  const privacyHtml = privacySource.replace(
    '<div id="root"></div>',
    `<div id="root">${renderer.renderPrivacyPage()}</div>`,
  );
  await writeFile(path.join(output, 'privacy/browser-extension/index.html'), privacyHtml);
} finally {
  await rm(rendererPath, { force: true });
}

console.log(`Built static site at ${path.relative(root, output)}`);
