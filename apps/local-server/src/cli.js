import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureLocalDaemon, installRuntimeVersion, localServiceStatus, stopLocalDaemon } from '../../../packages/local-runtime/src/manager.js';
import { resolveDataHome, resolveRuntimeHome } from '../../../packages/local-runtime/src/paths.js';

const distRoot = path.dirname(fileURLToPath(import.meta.url));
const metadata = JSON.parse(await readFile(path.join(distRoot, 'package.json'), 'utf8'));
async function ensureService() {
  const dataHome = resolveDataHome();
  const runtimeHome = resolveRuntimeHome({ dataHome });
  const versionHome = await installRuntimeVersion({ sourceVersionHome: distRoot, runtimeHome, version: metadata.version });
  return ensureLocalDaemon({ dataHome, runtimeHome, versionHome, version: metadata.version });
}
function openBrowser(url) {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.once('error', error => process.stderr.write(`Could not open browser: ${error.message}\n`));
  child.unref();
}
async function installAgent(agent) {
  // Agent-specific setup stays at the product edge. MCP and Skill contracts
  // remain shared so additional client installers do not branch the runtime.
  const installers = { workbuddy: 'install.cjs' };
  const entry = installers[agent];
  if (!entry) throw new Error(`Unsupported Agent installer: ${agent || '(missing)'}. Available: ${Object.keys(installers).join(', ')}`);
  const installer = spawn(process.execPath, [path.join(distRoot, entry), '--agent', agent], { stdio: 'inherit' });
  const code = await new Promise((resolve, reject) => {
    installer.once('error', reject);
    installer.once('exit', (status, signal) => resolve(status ?? (signal ? 1 : 0)));
  });
  if (code !== 0) process.exitCode = code;
}
try {
  const [mode = 'mcp', action] = process.argv.slice(2);
  if (mode === 'install' && action === '--agent' && process.argv.length === 5) {
    await installAgent(process.argv[4]);
  } else if (mode === 'mcp') {
    const endpoint = await ensureService();
    const { startStdioMcp } = await import(pathToFileURL(path.join(distRoot, 'mcp.cjs')).href);
    await startStdioMcp({ ...endpoint, url: `http://${endpoint.host}:${endpoint.port}/` }, { packageVersion: metadata.version });
  } else if (mode === 'service' && action === 'status') {
    const status = await localServiceStatus();
    process.stdout.write(status.running ? `CoSpace ${status.version} ${status.url}\n` : 'CoSpace Local Server is not running.\n');
  } else if (mode === 'service' && action === 'stop') {
    await stopLocalDaemon(); process.stdout.write('CoSpace Local Server stopped. Data was preserved.\n');
  } else if (mode === 'service' && ['start', 'open', 'restart'].includes(action)) {
    if (action === 'restart') await stopLocalDaemon();
    const endpoint = await ensureService(); const url = `http://${endpoint.host}:${endpoint.port}/`;
    if (action === 'open') openBrowser(url);
    process.stdout.write(`CoSpace Local Server: ${url}\n`);
  } else throw new Error(`Unknown command: ${[mode, action].filter(Boolean).join(' ')}`);
} catch (error) { process.stderr.write(`CoSpace Local Server: ${error.message}\n`); process.exitCode = 1; }
