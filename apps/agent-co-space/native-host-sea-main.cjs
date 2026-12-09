const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const hostDirectory = path.dirname(process.execPath);
let runtime;
try {
  const config = JSON.parse(readFileSync(path.join(hostDirectory, 'runtime-path.json'), 'utf8'));
  if (typeof config.runtimeExecutable !== 'string' || !path.isAbsolute(config.runtimeExecutable)) {
    throw new Error('Invalid runtime path');
  }
  runtime = config.runtimeExecutable;
} catch {
  process.stderr.write(
    'CoSpace Native Messaging Host runtime configuration is missing or invalid.\n',
  );
  process.exitCode = 1;
}
const hostScript = path.join(hostDirectory, 'host.mjs');
if (runtime) {
  const child = spawn(runtime, [hostScript, ...process.argv.slice(1)], {
    stdio: 'inherit',
    windowsHide: true,
  });
  child.once('error', () => {
    process.stderr.write('CoSpace Native Messaging Host could not start.\n');
    process.exitCode = 1;
  });
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}
