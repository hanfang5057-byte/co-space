import { build } from 'esbuild';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireClientCss } from './lib/client-css.mts';
import { localBuildVersion } from './local-build-version.mts';
const root = path.resolve(import.meta.dirname, '..');
const adapter = path.join(root, 'adapters/dsh');
// Keep the intermediate output in memory: a fixed staging path in the repository
// root made two concurrent builds delete each other's files.
const result = await build({
  entryPoints: [path.join(adapter, 'client/index.tsx')],
  outfile: path.join(adapter, 'client.js'),
  write: false,
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2020',
  jsx: 'automatic',
  minify: true,
  metafile: true,
  loader: { '.svg': 'dataurl', '.png': 'dataurl' },
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  define: {
    __COSPACE_BUILD_VERSION__: JSON.stringify(localBuildVersion),
    __COSPACE_DEBUG_BUILD__: process.env.COSPACE_DEBUG_BUILD === '1' ? 'true' : 'false',
  },
  logLevel: 'info',
});
// A second React copy would break hooks and split context; fail the build instead.
const packaged = Object.keys(result.metafile.inputs).filter((input) =>
  /(?:^|\/)node_modules\/(?:react|react-dom)(?:\/|$)/.test(input),
);
if (packaged.length)
  throw new Error(`Refusing to bundle React into the client: ${packaged.join(', ')}`);

const code = result.outputFiles?.find((file) => file.path.endsWith('.js'))?.text;
if (code === undefined) throw new Error('Client build produced no JavaScript output');
// A missing stylesheet used to be baked in as `""`, which shipped an unstyled
// panel with every check green; fail here instead of writing that bundle.
const css = requireClientCss(
  result.outputFiles?.find((file) => file.path.endsWith('.css'))?.text,
  path.join(adapter, 'client/index.tsx'),
);
// The wrapper's require is the host module table; React must stay external there.
if (!/require\(["']react["']\)/.test(code) || !/require\(["']react\/jsx-runtime["']\)/.test(code))
  throw new Error('Client bundle must require the host React runtime');
if (/react-dom/.test(code)) throw new Error('Client bundle must not contain react-dom');
// The stylesheet is a factory-scoped constant, not a factory side effect: the
// client entry appends it inside apply and removes it with the plugin scope.
const wrapped = `window.__ModuleLoader__.load({id:'dsh-plugin-space',factory(require){const __COSPACE_CSS__=${JSON.stringify(css)};const module={exports:{}}; (function(module,exports,require){\n${code}\n})(module,module.exports,require);return module.exports;}});\n`;
// Replace atomically so a failed or concurrent build never leaves a truncated
// bundle for the packager to copy.
const target = path.join(adapter, 'client.js');
const staging = `${target}.${process.pid}.tmp`;
await writeFile(staging, wrapped);
await rename(staging, target);
const metafileDirectory = process.env.COSPACE_BUILD_METAFILE_DIR;
if (metafileDirectory) {
  if (!path.isAbsolute(metafileDirectory))
    throw new Error('COSPACE_BUILD_METAFILE_DIR must be an absolute path');
  await mkdir(metafileDirectory, { recursive: true });
  await writeFile(path.join(metafileDirectory, 'client.json'), JSON.stringify(result.metafile));
}
