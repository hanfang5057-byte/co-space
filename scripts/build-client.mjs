import {build} from 'esbuild';
import {readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import { localBuildVersion } from './local-build-version.mjs';
const root=path.resolve(import.meta.dirname,'..');const adapter=path.join(root,'adapters/dsh');const temp=path.join(root,'.space-client-build.cjs');
const result=await build({entryPoints:[path.join(adapter,'client/index.jsx')],outfile:temp,bundle:true,format:'cjs',platform:'browser',target:'es2020',jsx:'automatic',minify:true,metafile:true,loader:{'.svg':'dataurl','.png':'dataurl'},external:['react','react-dom','react/jsx-runtime'],define:{__COSPACE_BUILD_VERSION__:JSON.stringify(localBuildVersion),__COSPACE_DEBUG_BUILD__:process.env.COSPACE_DEBUG_BUILD==='1'?'true':'false'},logLevel:'info'});
// A second React copy would break hooks and split context; fail the build instead.
const packaged=Object.keys(result.metafile.inputs).filter(input=>/(?:^|\/)node_modules\/(?:react|react-dom)(?:\/|$)/.test(input));
if(packaged.length) throw new Error(`Refusing to bundle React into the client: ${packaged.join(', ')}`);

const cssPath=path.join(root,'.space-client-build.css');
const [code,css]=await Promise.all([readFile(temp,'utf8'),readFile(cssPath,'utf8')]);
// The wrapper's require is the host module table; React must stay external there.
if(!/require\(["']react["']\)/.test(code)||!/require\(["']react\/jsx-runtime["']\)/.test(code)) throw new Error('Client bundle must require the host React runtime');
if(/react-dom/.test(code)) throw new Error('Client bundle must not contain react-dom');
const wrapped=`window.__ModuleLoader__.load({id:'dsh-plugin-space',factory(require){const module={exports:{}}; (function(module,exports,require){\n${code}\n})(module,module.exports,require);const style=document.createElement('style');style.textContent=${JSON.stringify(css)};document.head.append(style);return module.exports;}});\n`;
await writeFile(path.join(adapter,'client.js'),wrapped);await Promise.all([rm(temp),rm(cssPath)]);
